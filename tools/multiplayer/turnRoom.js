import { stepsPerSecond } from '../../src/simulation/clock'
import { nodeCount, runDistribution } from './distribution.js'
import { sampleApproach, sampleDenseGroup } from './load.js'
import { connectTurnPair } from './turnPair.js'
import { TurnRoomError, TurnSession } from './turnSession.js'

export { TurnRoomError }

function assignServers(size, iceServers) {
    const servers = Array.from({ length: size }, () => [])
    let pairs = 0
    for (let a = 0; a < nodeCount; a++) {
        for (let b = a + 1; b < size; b++) {
            servers[a][b] = servers[b][a] = iceServers[pairs++]
        }
    }
    if (!iceServers.length) return servers

    if (iceServers.length !== pairs) throw new TurnRoomError('keys')
    for (const server of iceServers) {
        const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls]
        if (urls.length !== 1 || !/^turn:[^/?#@\s]+\?transport=udp$/.test(urls[0])
            || !server?.username || !server.credential) {
            throw new TurnRoomError('credentials')
        }
    }
    return servers
}

class RoomProbe {
    #servers
    #routes
    #sessions = []
    #connections = new AbortController()
    #onProgress
    #windowMs
    #windows
    #next = 1
    #peakHostSendBps = 0
    #peakTotalSendBps = 0
    #host = 0
    #switchedMs = null
    #rejections = {}

    constructor(size, iceServers, durationMs, migrate, onProgress) {
        this.#servers = assignServers(size, iceServers)
        this.#routes = Array.from({ length: size }, () => [])
        this.#onProgress = onProgress
        // Разделяем окна на границе смены хоста, без короткого остатка в конце.
        const phases = migrate ? 2 : 1
        this.#windows = phases * Math.max(1, Math.round(durationMs / phases / 1000))
        this.#windowMs = durationMs / this.#windows
    }

    openEndpoint = (id, peer) => {
        const session = new TurnSession(id, peer, this.#servers[id][peer])
        this.#sessions.push(session)
        this.#routes[id][peer] = session
        return session.endpoint
    }

    async connectPair(link) {
        const { a, b } = link
        await connectTurnPair(this.#routes[a][b], this.#routes[b][a], this.#connections.signal)
        link.sendEvent(a, { type: 'ping' })
    }

    stopConnecting() {
        this.#connections.abort()
    }

    async start() {
        const deadline = performance.now() + 2000
        while (true) {
            try {
                await this.#sampleSessions()
                return
            } catch (error) {
                if (!(error instanceof TurnRoomError) || performance.now() >= deadline) throw error
                await new Promise(resolve => setTimeout(resolve, 100))
            }
        }
    }

    async #sampleSessions() {
        const timeMs = performance.now()
        const samples = await Promise.all(this.#sessions.map(session => session.readTransport()))
        // Начинаем общее окно только после подтверждения обеих сторон всех пар.
        return this.#sessions.map((session, index) => session.recordSample(timeMs, samples[index]))
    }

    due(nowMs) {
        if (this.#next >= this.#windows || nowMs < this.#next * this.#windowMs) return false
        this.#next = Math.floor(nowMs / this.#windowMs) + 1
        return true
    }

    async sample(host) {
        const rates = await this.#sampleSessions()
        let hostSend = 0
        let totalSend = 0
        let peakSendBps = 0
        let peakReceiveBps = 0
        for (const [index, session] of this.#sessions.entries()) {
            if (session.id === host) hostSend += rates[index]
            totalSend += rates[index]
            peakSendBps = Math.max(peakSendBps, session.peakSendBps)
            peakReceiveBps = Math.max(peakReceiveBps, session.peakReceiveBps)
        }
        this.#peakHostSendBps = Math.max(this.#peakHostSendBps, hostSend)
        this.#peakTotalSendBps = Math.max(this.#peakTotalSendBps, totalSend)
        if (await this.#onProgress?.({ peakSendBps, peakReceiveBps }) === false) {
            throw new TurnRoomError('limit')
        }
    }

    sent(from, to, bytes, count, buffered, host, sequence) {
        this.#routes[from][to].sent(sequence, count)
    }

    received(from, to, bytes, host, sequence) {
        this.#routes[to][from].received(this.#routes[from][to], sequence)
    }

    dropped(from, to, reason, count) {
        const session = this.#routes[from][to]
        if (reason === 'budget') session.budgetDrops += count
        if (reason === 'queue') session.queueDrops += count
    }

    rejected(to, reason) {
        this.#rejections[reason] = (this.#rejections[reason] ?? 0) + 1
    }

    accepted(to, owner, sourceMs, periodMs, host) {
        const sender = to < nodeCount ? owner : host
        this.#routes[to][sender].accepted++
    }

    tick() {}
    work() {}

    switched(nowMs, host) {
        this.#switchedMs = nowMs
        this.#host = host
    }

    report(migrate) {
        if (migrate && (this.#host !== 1 || this.#switchedMs === null)) {
            throw new TurnRoomError('handover')
        }

        for (const session of this.#sessions) {
            const expected = session.id < nodeCount || session.peer === 0 || session.peer === this.#host
            if (expected && !session.accepted) throw new TurnRoomError('delivery')
        }

        return {
            host: this.#host, switchedMs: this.#switchedMs, rejections: this.#rejections,
            peakHostSendBps: this.#peakHostSendBps, peakTotalSendBps: this.#peakTotalSendBps,
            sessions: this.#sessions.map(session => session.report(this.#routes[session.peer][session.id], this.#host))
        }
    }
}

export async function runTurnRoom({ size, scenario, seconds, iceServers, onProgress }) {
    const supported = scenario === 'normal' ? [2, 4, 8, 16].includes(size)
        : size === 16 && (scenario === 'dense' || scenario === 'handover')
    if (!supported || !Number.isFinite(seconds) || seconds <= 0 || !Array.isArray(iceServers)) {
        throw new TurnRoomError('settings')
    }

    const migrate = scenario === 'handover'
    const durationMs = seconds * 1000
    const probe = new RoomProbe(size, iceServers, durationMs, migrate, onProgress)
    const sampleCar = scenario === 'dense' ? sampleDenseGroup : sampleApproach
    const cars = Array.from({ length: size }, () => ({}))
    function sample(id, step) {
        sampleCar(cars[id], id, step / stepsPerSecond)
        return cars[id]
    }

    try {
        const { links, startedAtMs, elapsedMs, skipped } = await runDistribution({
            count: size, durationMs, migrate, sample, mode: 'adaptive', fault: 'clean',
            recovery: true, display: true, selective: true, metrics: probe, transportProbe: probe
        })
        return {
            size, scenario, startedAtMs, elapsedMs, skipped, links,
            relay: iceServers.length > 0, ...probe.report(migrate)
        }
    } catch (error) {
        // Исключения браузера могут содержать адрес сервера и параметры ICE.
        if (error instanceof TurnRoomError) throw error
        throw new TurnRoomError('connection')
    } finally {
        probe.stopConnecting()
    }
}
