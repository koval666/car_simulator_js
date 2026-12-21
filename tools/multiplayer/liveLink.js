import { createEndpoint, describe } from './rtcLink.js'

const snapshotBytes = 64
const maxQueuedSnapshots = 4
const eventQueueLimit = 16 * 1024
const responseTimeoutMs = 15000

function transportMetrics(stats) {
    const transport = [...stats.values()].find(item => item.type === 'transport')
    const pair = stats.get(transport?.selectedCandidatePairId)
    const local = stats.get(pair?.localCandidateId)?.candidateType
    const remote = stats.get(pair?.remoteCandidateId)?.candidateType
    return {
        route: local && remote ? `${local} ↔ ${remote}` : null,
        transportSentBytes: transport?.bytesSent ?? null,
        transportReceivedBytes: transport?.bytesReceived ?? null
    }
}

function receiveLimit(perSecond) {
    let start = performance.now()
    let count = 0
    return () => {
        const now = performance.now()
        if (now - start >= 1000) {
            count = 0
            start = now
        }
        return ++count <= perSecond
    }
}

function trackSnapshots(channel, hz, metrics, disconnect) {
    const allowed = receiveLimit(180)
    const packet = new DataView(new ArrayBuffer(snapshotBytes))
    const recent = new Uint32Array(256)
    let newest = 0
    let lastArrival
    let started
    let nextSlot = 1
    let timer

    function maxGapMs(now) {
        if (started === undefined) return 0
        const gap = now - Math.max(started, lastArrival ?? started)
        return Math.max(metrics.maxGapMs, gap)
    }

    channel.onmessage = ({ data }) => {
        if (!allowed() || !(data instanceof ArrayBuffer) || data.byteLength !== snapshotBytes) {
            return disconnect('Нарушено ограничение потока снимков')
        }
        const sequence = new DataView(data).getUint32(0)
        const index = sequence % recent.length
        if (!sequence || sequence <= newest - recent.length || sequence === recent[index]) return
        recent[index] = sequence
        metrics.received++
        metrics.receivedBytes += snapshotBytes

        if (sequence > newest) {
            const now = performance.now()
            metrics.maxGapMs = maxGapMs(now)
            lastArrival = now
            newest = sequence
        } else {
            metrics.late++
        }
        metrics.missing = newest - metrics.received
    }

    function schedule() {
        const deadline = started + nextSlot * 1000 / hz
        timer = setTimeout(tick, Math.ceil(deadline - performance.now()))
    }

    function tick() {
        if (channel.readyState !== 'open') return
        const slot = Math.floor((performance.now() - started) * hz / 1000)
        if (slot < nextSlot) return schedule()
        metrics.skipped += slot - nextSlot
        nextSlot = slot + 1

        if (channel.bufferedAmount >= maxQueuedSnapshots * snapshotBytes) {
            metrics.throttled++
        } else {
            packet.setUint32(0, metrics.sent + 1)
            try {
                channel.send(packet.buffer)
                metrics.sent++
                metrics.sentBytes += snapshotBytes
                metrics.peakBufferedBytes = Math.max(metrics.peakBufferedBytes, channel.bufferedAmount)
            } catch {
                metrics.throttled++
            }
        }
        schedule()
    }

    return {
        start(now) {
            started = now
            schedule()
        },
        maxGapMs,
        stop() {
            clearTimeout(timer)
            channel.onmessage = null
        }
    }
}

export function createLiveLink({ iceServers, hz = 60, role, onMetrics, onReady, onClose, onEvent }) {
    if (hz !== 30 && hz !== 60) throw new RangeError('Частота снимков должна быть 30 или 60 Гц')
    const { pc, events, snapshots } = createEndpoint(iceServers)
    const controller = new AbortController()
    const metrics = {
        rttSamples: 0, minRttMs: 0, meanRttMs: 0, maxRttMs: 0,
        hz, sent: 0, received: 0, missing: 0, late: 0, skipped: 0, throttled: 0,
        peakBufferedBytes: 0, maxGapMs: 0, sentBytes: 0, receivedBytes: 0,
        route: null, transportSentBytes: null, transportReceivedBytes: null
    }
    const stream = trackSnapshots(snapshots, hz, metrics, disconnect)
    const allowed = receiveLimit(20)
    const encoder = new TextEncoder()
    let closed = false
    let pendingPing = false
    let pingAt
    let started
    let rttMs
    let readingStats = false
    let heartbeat
    let finished

    function close() {
        if (closed) return
        closed = true
        controller.abort()
        clearInterval(heartbeat)
        stream.stop()
        if (started !== undefined && !finished) finished = snapshot()
        pc.onconnectionstatechange = events.onmessage = null
        for (const channel of [events, snapshots]) {
            channel.onopen = channel.onerror = channel.onclose = null
            channel.close()
        }
        pc.close()
        if (finished) onMetrics?.(finished)
    }

    function disconnect(reason, code = 'linkClosed') {
        if (closed) return
        close()
        onClose(reason, code)
    }

    function sendEvent(data) {
        if (closed || events.readyState !== 'open') return false
        const size = encoder.encode(data).byteLength
        if (events.bufferedAmount + size > eventQueueLimit) return false
        try {
            events.send(data)
            metrics.sentBytes += size
            return true
        } catch {
            return false
        }
    }

    async function readTransport() {
        if (readingStats) return report()
        readingStats = true
        try {
            const stats = await pc.getStats()
            if (!closed && !finished) Object.assign(metrics, transportMetrics(stats))
        } catch {
            metrics.route = metrics.transportSentBytes = metrics.transportReceivedBytes = null
        } finally {
            readingStats = false
        }
        if (!closed && !finished) report()
    }

    function ping() {
        if (pingAt !== undefined) {
            if (performance.now() - pingAt >= responseTimeoutMs) disconnect('Нет ответа по WebRTC 15 с')
            return
        }
        if (!sendEvent('ping')) return disconnect('Не удалось отправить ping по WebRTC')
        pingAt = performance.now()
    }

    function snapshot() {
        const now = performance.now()
        return { ...metrics, elapsedMs: now - started, maxGapMs: stream.maxGapMs(now), rttMs: rttMs ?? null }
    }

    function report() {
        onMetrics?.(snapshot())
    }

    async function finishMetrics() {
        if (closed || started === undefined) return
        if (finished) return finished
        clearInterval(heartbeat)
        stream.stop()
        finished = snapshot()

        let timer, cancel
        const limit = new Promise(resolve => {
            cancel = () => resolve(null)
            timer = setTimeout(cancel, 1000)
            controller.signal.addEventListener('abort', cancel)
        })
        try {
            const stats = await Promise.race([pc.getStats(), limit])
            if (stats) Object.assign(finished, transportMetrics(stats))
            else finished.transportSentBytes = finished.transportReceivedBytes = null
        } catch {
            finished.transportSentBytes = finished.transportReceivedBytes = null
        } finally {
            clearTimeout(timer)
            controller.signal.removeEventListener('abort', cancel)
        }
        return finished
    }

    function start() {
        started = performance.now()
        heartbeat = setInterval(() => {
            ping()
            if (!closed) readTransport()
        }, 1000)
        stream.start(started)
        onReady()
        if (!closed) readTransport()
    }

    function handshake() {
        if (started !== undefined || events.readyState !== 'open' || snapshots.readyState !== 'open') return
        if (role === 'guest') {
            if (pingAt === undefined) ping()
        } else if (pendingPing) {
            if (!sendEvent('pong')) return disconnect('Не удалось подтвердить вход по WebRTC')
            start()
        }
    }

    events.onmessage = ({ data }) => {
        if (!allowed() || typeof data !== 'string' || data.length > 4096) {
            return disconnect('Нарушено ограничение служебных сообщений')
        }
        metrics.receivedBytes += encoder.encode(data).byteLength
        if (data === 'ping') {
            if (started === undefined) {
                pendingPing = true
                handshake()
            } else if (!sendEvent('pong')) {
                disconnect('Не удалось ответить по WebRTC')
            }
        } else if (data === 'pong' && pingAt !== undefined) {
            rttMs = performance.now() - pingAt
            metrics.rttSamples++
            metrics.minRttMs = metrics.rttSamples === 1 ? rttMs : Math.min(metrics.minRttMs, rttMs)
            metrics.maxRttMs = Math.max(metrics.maxRttMs, rttMs)
            metrics.meanRttMs += (rttMs - metrics.meanRttMs) / metrics.rttSamples
            pingAt = undefined
            if (started === undefined) start()
        } else if (started !== undefined && data.startsWith('{')) {
            onEvent(data)
        }
    }

    for (const channel of [events, snapshots]) {
        channel.onopen = handshake
        channel.onclose = () => disconnect('Канал WebRTC закрыт', 'channelClosed')
        channel.onerror = () => disconnect('Ошибка канала WebRTC', 'channelError')
    }
    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') {
            const code = pc.iceConnectionState === 'failed' ? 'iceFailed' : 'connectionFailed'
            disconnect('Нет прямого соединения WebRTC', code)
        }
    }

    return {
        pc, sendEvent, finishMetrics, close,
        describe: gatheringTimeoutMs => describe(pc, controller.signal, gatheringTimeoutMs)
    }
}
