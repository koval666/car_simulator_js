import { connectTurnPair } from './turnPair.js'
import { TurnRoomError, TurnSession } from './turnSession.js'

export { TurnRoomError }

const pairs = 24
const warmupSeconds = 5
const seconds = 30
const drainMs = 2000
const queueBytes = 16_000
const transportLimit = 450_000_000
const batchMs = 10
const groupBytes = 50_000
const packetsPerGroup = 45
const packetBytes = Math.floor(groupBytes / packetsPerGroup)
const lastPacketBytes = packetBytes + groupBytes % packetsPerGroup
const delay = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, Math.ceil(ms))))

function capacityProfile(targetMbps) {
    if (![30, 35, 40].includes(targetMbps)) throw new TurnRoomError('settings')

    const packetsPerBatch = targetMbps * 125 * batchMs * packetsPerGroup / groupBytes
    function phase(duration) {
        const bytes = targetMbps * 125_000 * duration
        const packets = Math.ceil(bytes * packetsPerGroup / groupBytes)
        // При 35 Мбит/с прогрев заканчивается посередине группы.
        const tailBytes = (bytes % groupBytes || groupBytes) - (packets - 1) % packetsPerGroup * packetBytes
        return { bytes, packets, tailBytes }
    }

    return {
        targetMbps, batchMs, packetsPerBatch, packetsPerGroup, packetBytes, lastPacketBytes,
        warmup: phase(warmupSeconds), measurement: phase(seconds)
    }
}

function validateServers(iceServers) {
    if (!Array.isArray(iceServers)) throw new TurnRoomError('settings')
    if (!iceServers.length) return
    if (iceServers.length !== pairs) throw new TurnRoomError('keys')

    const users = new Set()
    for (const server of iceServers) {
        const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls]
        if (urls.length !== 1 || !/^turn:[^/?#@\s]+\?transport=udp$/.test(urls[0])
            || !server?.username || !server.credential || users.has(server.username)) {
            throw new TurnRoomError('credentials')
        }
        users.add(server.username)
    }
}

async function readRoutes(sessions) {
    const reports = await Promise.all(sessions.map(session => session.readTransport()))
    const transportSentBytes = reports.reduce((sum, report) => sum + report.bytesSent, 0)
    const transportReceivedBytes = reports.reduce((sum, report) => sum + report.bytesReceived, 0)
    if (transportSentBytes + transportReceivedBytes >= transportLimit) throw new TurnRoomError('limit')

    const rtt = reports.filter(report => Number.isFinite(report.rtt)).map(report => report.rtt * 1000)
    return { rtt, transportSentBytes, transportReceivedBytes, verifiedEndpoints: reports.length }
}

async function connect(sessions, iceServers, signal) {
    for (let i = 0; i < pairs; i++) {
        const id = 2 * i
        sessions.push(new TurnSession(id, id + 1, iceServers[i]))
        sessions.push(new TurnSession(id + 1, id, iceServers[i]))
    }

    await Promise.all(Array.from({ length: pairs }, async (_, index) => {
        const left = sessions[2 * index]
        const right = sessions[2 * index + 1]
        await connectTurnPair(left, right, signal)
        left.endpoint.events.send('ping')
        right.endpoint.events.send('ping')
    }))

    const deadline = performance.now() + 2000
    while (true) {
        try {
            const { transportSentBytes, transportReceivedBytes, verifiedEndpoints } = await readRoutes(sessions)
            return { transportSentBytes, transportReceivedBytes, verifiedEndpoints }
        } catch (error) {
            if (!(error instanceof TurnRoomError) || performance.now() >= deadline) throw error
            await delay(100)
        }
    }
}

function summarizeRtt(samples) {
    samples.sort((a, b) => a - b)
    const percentile = fraction => samples[Math.ceil(samples.length * fraction) - 1] ?? null
    return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) }
}

function createTraffic(sessions, start, profile) {
    const { warmup, measurement, packetsPerBatch } = profile
    const maxPacketsPerBatch = Math.min(Math.ceil(packetsPerBatch) + 1, Math.floor(52_000 / lastPacketBytes))
    const channels = sessions.map(session => session.endpoint.snapshots)
    const finish = start + seconds * 1000
    const windows = Array.from({ length: seconds }, (_, index) => ({
        second: index + 1, sentBytes: 0, receivedBytes: 0, sentPackets: 0, receivedPackets: 0
    }))
    const active = new Set()
    const pending = new Uint16Array(warmup.packets + measurement.packets)
    let maxBufferedBytes = 0
    let deliveredPackets = 0
    let latePackets = 0

    for (const { endpoint, peer } of sessions) {
        endpoint.snapshots.onmessage = ({ data }) => {
            const now = performance.now()
            if (now >= finish + drainMs || data.byteLength < 4) return
            const sequence = new DataView(data).getUint32(0)
            if (sequence % channels.length !== peer || pending[sequence] !== data.byteLength) return

            // Когорту отправок отслеживаем отдельно. Добег влияет только на потери.
            if (sequence >= warmup.packets) {
                deliveredPackets++
                if (now >= finish) latePackets++
            }
            pending[sequence] = 0
            const window = windows[Math.floor((now - start) / 1000)]
            if (window) {
                window.receivedBytes += data.byteLength
                window.receivedPackets++
                active.add(peer)
            }
        }
    }

    async function send(signal) {
        const regular = new DataView(new ArrayBuffer(packetBytes))
        const last = new DataView(new ArrayBuffer(lastPacketBytes))

        async function sendPhase(origin, end, firstSequence, phase) {
            const tail = new DataView(new ArrayBuffer(phase.tailBytes))
            let next = origin
            let scheduled = 0
            while (next < end) {
                while (performance.now() < next) await delay(next - performance.now())
                signal.throwIfAborted()
                const now = performance.now()
                if (now >= end) return

                // При отставании добираем по одному пакету в пределах 52 000 Б за 10 мс.
                const elapsedBatches = Math.floor((now - origin) / batchMs) + 1
                next = origin + elapsedBatches * batchMs
                const due = Math.min(phase.packets, Math.ceil(elapsedBatches * packetsPerBatch))
                const limit = Math.min(due, scheduled + maxPacketsPerBatch)
                while (scheduled < limit) {
                    const sequence = firstSequence + scheduled++
                    const channel = channels[sequence % channels.length]
                    const packet = scheduled === phase.packets ? tail
                        : scheduled % packetsPerGroup === 0 ? last : regular
                    if (channel.bufferedAmount + packet.byteLength > queueBytes) continue
                    const time = performance.now()
                    if (time >= end) return

                    const window = windows[Math.floor((time - start) / 1000)]
                    packet.setUint32(0, sequence)
                    channel.send(packet.buffer)
                    maxBufferedBytes = Math.max(maxBufferedBytes, channel.bufferedAmount)
                    pending[sequence] = packet.byteLength
                    if (window) {
                        window.sentBytes += packet.byteLength
                        window.sentPackets++
                    }
                }
            }
        }

        const warmupMs = warmupSeconds * 1000
        await sendPhase(start - warmupMs, start, 0, warmup)
        await sendPhase(start, finish, warmup.packets, measurement)
    }

    function report(count, drained = false) {
        const completed = windows.slice(0, count).map(window => ({
            ...window, sentMbps: window.sentBytes / 125_000, receivedMbps: window.receivedBytes / 125_000
        }))
        const sentBytes = completed.reduce((total, window) => total + window.sentBytes, 0)
        const receivedBytes = completed.reduce((total, window) => total + window.receivedBytes, 0)
        const sentPackets = completed.reduce((total, window) => total + window.sentPackets, 0)
        const receivedPackets = completed.reduce((total, window) => total + window.receivedPackets, 0)
        return {
            windows: completed, sentBytes, receivedBytes, sentPackets, receivedPackets,
            sentMbps: sentBytes / (125_000 * count), receivedMbps: receivedBytes / (125_000 * count),
            minSentMbps: Math.min(...completed.map(window => window.sentMbps)),
            minReceivedMbps: Math.min(...completed.map(window => window.receivedMbps)),
            activeEndpoints: active.size, maxBufferedBytes,
            ...(drained ? {
                skippedPackets: measurement.packets - sentPackets,
                latePackets, lostPackets: sentPackets - deliveredPackets
            } : {})
        }
    }

    return { send, report }
}

export async function runCapacity({ iceServers, onProgress, targetMbps = 40 }) {
    const profile = capacityProfile(targetMbps)
    validateServers(iceServers)
    const sessions = []
    const controller = new AbortController()
    const { signal } = controller
    const settings = {
        pairs, relay: Boolean(iceServers.length), warmupSeconds, seconds, ...profile
    }
    async function progress(phase, data = {}) {
        if (await onProgress?.({ phase, ...settings, ...data }) === false) throw new TurnRoomError('limit')
    }

    try {
        await progress('connecting')
        const initial = await connect(sessions, iceServers, signal)
        await progress('warmup', initial)
        const origin = performance.now()
        const start = origin + warmupSeconds * 1000
        const startedAtMs = Date.now() + warmupSeconds * 1000
        const traffic = createTraffic(sessions, start, profile)
        const samples = []

        async function monitor() {
            for (let second = 1 - warmupSeconds; second <= seconds; second++) {
                await delay(start + second * 1000 - performance.now())
                signal.throwIfAborted()
                const { rtt, ...transport } = await readRoutes(sessions)
                if (second < 0) {
                    await progress('warmup', transport)
                    continue
                }
                samples.push(...rtt)
                const partial = second ? traffic.report(second) : {}
                await progress('measuring', { ...transport, ...partial, startedAtMs })
            }
        }

        await Promise.all([traffic.send(signal), monitor()])
        await delay(start + seconds * 1000 + drainMs - performance.now())
        const { transportSentBytes, transportReceivedBytes, verifiedEndpoints } = await readRoutes(sessions)
        const result = {
            ...settings, transportSentBytes, transportReceivedBytes, verifiedEndpoints,
            ...traffic.report(seconds, true), startedAtMs,
            finishedAtMs: startedAtMs + seconds * 1000, rttMs: summarizeRtt(samples)
        }
        await progress('done', result)
        return result
    } catch (error) {
        if (error instanceof TurnRoomError) throw error
        throw new TurnRoomError('connection')
    } finally {
        controller.abort()
        for (const session of sessions) session.endpoint.pc.close()
    }
}
