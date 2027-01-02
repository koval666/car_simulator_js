import { stepsPerSecond } from '../../src/simulation/clock'
import { maxAgeMs, nodeCount, runDistribution } from './distribution.js'
import { sampleApproach, sampleDenseGroup } from './load.js'
import { connectTurnPair } from './turnPair.js'
import { TurnRoomError, TurnSession } from './turnSession.js'

export { TurnRoomError }

function assignServers(size, iceServers, tls) {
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
        const validUrl = tls ? urls[0] === 'turns:turn.ya-gonka.teadev.ru:443?transport=tcp'
            : /^turn:[^/?#@\s]+\?transport=udp$/.test(urls[0])
        if (urls.length !== 1 || !validUrl || !server?.username || !server.credential) {
            throw new TurnRoomError('credentials')
        }
    }
    return servers
}

function delaySummary(delays) {
    if (!delays.length) return { count: 0 }

    delays.sort((a, b) => a - b)
    const percentile = fraction => delays[Math.ceil(delays.length * fraction) - 1]
    return {
        count: delays.length, meanMs: delays.reduce((sum, value) => sum + value, 0) / delays.length,
        p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99), maxMs: delays.at(-1)
    }
}

function deliveryCounters() {
    return {
        sent: 0, received: 0, lost: 0, sentStates: 0, lostStates: 0, sentBytes: 0, lostBytes: 0,
        over100Ms: 0, afterDrain: 0, queueDrops: 0, budgetDrops: 0, peakBufferedBytes: 0
    }
}

function transportCounters() {
    return {
        messagesSent: 0, messagesReceived: 0, packetsSent: 0, packetsReceived: 0,
        packetsDiscardedOnSend: 0, routeChanges: 0
    }
}

class RoomProbe {
    #servers
    #tlsPorts
    #routes
    #sessions = []
    #connections = new AbortController()
    #onProgress
    #onReady
    #windowMs
    #windows
    #next = 1
    #peakHostSendBps = 0
    #peakTotalSendBps = 0
    #host = 0
    #hostOnly
    #createdMs = new Map()
    #playerDelays = []
    #backupDelays = []
    #phaseSources = new Set()
    #phaseRecipients = new Set()
    #switchedMs = null
    #switchStep
    #handover
    #lastReserve = new Map()
    #reserveStats = {
        sent: 0, accepted: 0, intervals: 0, over250Ms: 0, maxIntervalMs: null,
        staleGaps: 0, maxAgeMs: null, fallbacks: 0
    }
    #rejections = {}
    #deliveryDetails
    #startedMs
    #sampleMs
    draining = false

    constructor({ size, iceServers, durationMs, migrate, onProgress, onReady, hostOnly, tls, deliveryDetails }) {
        this.#hostOnly = hostOnly
        if (tls) this.#tlsPorts = { events: new Set(), stats: new Set(), selected: new Set() }
        this.#servers = assignServers(size, iceServers, tls)
        this.#routes = Array.from({ length: size }, () => [])
        this.#onProgress = onProgress
        this.#onReady = onReady
        // Разделяем окна на границе смены хоста, без короткого остатка в конце.
        const phases = migrate ? 2 : 1
        this.#windows = phases * Math.max(1, Math.round(durationMs / phases / 1000))
        this.#windowMs = durationMs / this.#windows
        if (deliveryDetails) {
            const intervals = Array.from({ length: this.#windows }, (_, i) => ({
                startMs: i * this.#windowMs, endMs: (i + 1) * this.#windowMs,
                toHost: deliveryCounters(), fromHost: deliveryCounters()
            }))
            this.#deliveryDetails = { intervals, transport: [] }
        }
    }

    openEndpoint = (id, peer) => {
        const session = new TurnSession(id, peer, this.#servers[id][peer], this.#tlsPorts)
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
                if (!this.#onReady) {
                    await this.#sampleSessions()
                    return performance.now()
                }
                await this.#readSessions()
                break
            } catch (error) {
                if (!(error instanceof TurnRoomError) || performance.now() >= deadline) throw error
                await new Promise(resolve => setTimeout(resolve, 100))
            }
        }

        // Время ожидания второй комнаты не должно попасть в первую секунду замера.
        if (!await this.#onReady()) throw new TurnRoomError('connection')
        await this.#sampleSessions()
        this.#startedMs = performance.now()
        return this.#startedMs
    }

    #readSessions() {
        return Promise.all(this.#sessions.map(session => session.readTransport(this.#hostOnly, this.#deliveryDetails)))
    }

    async #sampleSessions() {
        const timeMs = performance.now()
        const samples = await this.#readSessions()
        let interval
        if (this.#deliveryDetails && this.#sampleMs !== undefined) {
            interval = {
                startMs: this.#sampleMs - this.#startedMs, endMs: timeMs - this.#startedMs,
                toHost: transportCounters(), fromHost: transportCounters()
            }
            this.#deliveryDetails.transport.push(interval)
        }
        this.#sampleMs = timeMs
        // Начинаем общее окно только после подтверждения обеих сторон всех пар.
        return this.#sessions.map((session, index) => session.recordSample(timeMs, samples[index], interval))
    }

    due(nowMs) {
        if (this.#next >= this.#windows || nowMs < this.#next * this.#windowMs) return false
        this.#next = Math.floor(nowMs / this.#windowMs) + 1
        return true
    }

    async sample(host, start, elapsedMs, skipped) {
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
        const progress = { peakSendBps, peakReceiveBps }
        if (this.#handover) progress.handover = this.#handover
        if (this.#onReady) {
            Object.assign(progress, this.snapshot(), {
                startedAtMs: performance.timeOrigin + start, elapsedMs, skipped, links: this.#sessions.length / 2
            })
        }
        if (await this.#onProgress?.(progress) === false) {
            throw new TurnRoomError('limit')
        }
    }

    #deliveryInterval(from) {
        if (!this.#deliveryDetails) return
        const index = Math.floor((performance.now() - this.#startedMs) / this.#windowMs)
        // Последняя публикация может завершиться сразу за границей игрового окна.
        const interval = this.#deliveryDetails.intervals[Math.min(index, this.#windows - 1)]
        return from === this.#host ? interval.fromHost : interval.toHost
    }

    async observeLateMessages() {
        if (!this.#deliveryDetails) return
        this.draining = true
        const start = performance.now()
        this.#deliveryDetails.cutoffMs = start - this.#startedMs
        await new Promise(resolve => setTimeout(resolve, 1000))
        this.#deliveryDetails.drainMs = performance.now() - start
    }

    sent(from, to, bytes, count, buffered, host, sequence) {
        if (this.#hostOnly && from !== host && to !== host) throw new TurnRoomError('standby')
        if (to < nodeCount && to !== host && from !== host) this.#reserveStats.sent++
        this.#routes[from][to].sent(sequence, count, bytes, buffered, this.#deliveryInterval(from))
    }

    received(from, to, bytes, host, sequence) {
        this.#routes[to][from].received(this.#routes[from][to], sequence, this.draining)
    }

    dropped(from, to, reason, count) {
        const session = this.#routes[from][to]
        const interval = this.#deliveryInterval(from)
        if (reason === 'budget') {
            session.budgetDrops += count
            if (interval) interval.budgetDrops += count
        }
        if (reason === 'queue') {
            session.queueDrops += count
            if (interval) interval.queueDrops += count
        }
    }

    rejected(to, reason) {
        this.#rejections[reason] = (this.#rejections[reason] ?? 0) + 1
    }

    reserveFallback() {
        this.#reserveStats.fallbacks++
    }

    #recordReserve(to, owner, sourceMs, nowMs) {
        const key = owner * nodeCount + to
        const previous = this.#lastReserve.get(key)
        const stats = this.#reserveStats
        stats.accepted++
        if (previous) {
            const interval = nowMs - previous.receivedMs
            const age = nowMs - previous.sourceMs
            stats.intervals++
            if (interval > maxAgeMs) stats.over250Ms++
            if (age > maxAgeMs) stats.staleGaps++
            stats.maxIntervalMs = Math.max(stats.maxIntervalMs ?? 0, interval)
            stats.maxAgeMs = Math.max(stats.maxAgeMs ?? 0, age)
        }
        this.#lastReserve.set(key, { receivedMs: nowMs, sourceMs })
    }

    accepted(to, owner, sourceMs, periodMs, host, nowMs, latest) {
        const direct = this.#hostOnly ? to === host : to < nodeCount
        const sender = direct ? owner : host
        this.#routes[to][sender].accepted++
        if (direct) {
            if (this.#hostOnly) this.#phaseSources.add(owner)
            else if (to !== host && owner !== host) this.#recordReserve(to, owner, sourceMs, nowMs)
            return
        }

        const backup = to < nodeCount
        if (this.#hostOnly) {
            if (owner !== host) {
                const delays = backup ? this.#backupDelays : this.#playerDelays
                delays.push(nowMs - this.#createdMs.get(latest[3]))
                this.#phaseRecipients.add(to)
            } else if (this.#routes.length === 2) {
                this.#phaseRecipients.add(to)
            }
        }

        if (!this.#handover || latest[3] < this.#switchStep) return
        const index = backup ? this.#handover.backupIds.indexOf(to) : to - nodeCount
        const states = backup ? this.#handover.firstBackupStateMs : this.#handover.firstStateMs
        const forwards = backup ? this.#handover.firstBackupForwardMs : this.#handover.firstForwardMs
        const delay = nowMs - this.#switchedMs
        states[index] ??= delay
        if (owner !== host) forwards[index] ??= delay
    }

    tick(nowMs, step) {
        if (this.#hostOnly) this.#createdMs.set(step, nowMs)
        if (this.#handover) this.#switchStep ??= step
    }
    work() {}

    #checkPhase() {
        const others = this.#routes.length - 1
        if (this.#phaseSources.size !== others || this.#phaseRecipients.size !== others) {
            throw new TurnRoomError('delivery')
        }
    }

    switched(nowMs, host) {
        if (this.#hostOnly) {
            this.#checkPhase()
            this.#phaseSources.clear()
            this.#phaseRecipients.clear()
        }
        this.#switchedMs = nowMs
        this.#host = host
        this.#lastReserve.clear()
        const guests = this.#routes.length - nodeCount
        this.#handover = { firstStateMs: Array(guests).fill(null), firstForwardMs: Array(guests).fill(null) }
        if (this.#hostOnly) {
            this.#handover.backupIds = this.#routes.map((_, id) => id).filter(id => id < nodeCount && id !== host)
            this.#handover.firstBackupStateMs = Array(nodeCount - 1).fill(null)
            this.#handover.firstBackupForwardMs = Array(nodeCount - 1).fill(null)
        }
    }

    report(migrate) {
        if (migrate && (this.#host !== 1 || this.#switchedMs === null)) {
            throw new TurnRoomError('handover')
        }

        if (this.#hostOnly) {
            this.#checkPhase()
            return {
                ...this.snapshot(), deliveryDetails: this.#deliveryDetails,
                forwardDelay: { players: delaySummary(this.#playerDelays), backups: delaySummary(this.#backupDelays) }
            }
        }

        for (const session of this.#sessions) {
            const expected = session.id < nodeCount || session.peer === 0 || session.peer === this.#host
            if (expected && !session.accepted) throw new TurnRoomError('delivery')
        }

        const result = this.snapshot()
        if (this.#tlsPorts) {
            const { events, stats, selected } = this.#tlsPorts
            result.tlsRelayPorts = {
                events: events.size, stats: stats.size, selected: selected.size, total: new Set([...events, ...stats]).size
            }
        }
        return result
    }

    snapshot() {
        return {
            host: this.#host, switchedMs: this.#switchedMs, rejections: this.#rejections,
            reserveStats: this.#reserveStats, handover: this.#handover,
            peakHostSendBps: this.#peakHostSendBps, peakTotalSendBps: this.#peakTotalSendBps,
            sessions: this.#sessions.map(session => session.report(this.#routes[session.peer][session.id], this.#host))
        }
    }
}

export async function runTurnRoom({ size, scenario, seconds, iceServers, onProgress, onReady, tls = false, deliveryDetails = false,
    reserveRates = 'full', reserveHz = reserveRates === 'host-only' ? 0 : reserveRates === 'adaptive' ? 15 : 60 }) {

    const supported = scenario === 'normal' ? [2, 4, 8, 16].includes(size)
        : size === 16 && (scenario === 'dense' || scenario === 'handover')
    const hostOnly = reserveRates === 'host-only'
    const validRates = hostOnly && reserveHz === 0
        || reserveRates === 'full' && reserveHz === 60
        || reserveRates === 'adaptive' && [15, 10, 5, 2].includes(reserveHz)
    if (!supported || !validRates || !Number.isFinite(seconds) || seconds <= 0 || !Array.isArray(iceServers)) {
        throw new TurnRoomError('settings')
    }

    if (tls !== false && (tls !== true || size !== 2 || seconds !== 20 || reserveRates !== 'full'
        || iceServers.length !== 1 || onReady)) throw new TurnRoomError('settings')

    const migrate = scenario === 'handover'
    const durationMs = seconds * 1000
    const relay = iceServers.length > 0
    const progress = onReady ? sample => onProgress({ size, scenario, relay, ...sample }) : onProgress
    const probe = new RoomProbe({
        size, iceServers, durationMs, migrate, onProgress: progress, onReady, hostOnly, tls,
        deliveryDetails: deliveryDetails && hostOnly && onReady && !migrate
    })
    const sampleCar = scenario === 'dense' ? sampleDenseGroup : sampleApproach
    const cars = Array.from({ length: size }, () => ({}))
    function sample(id, step) {
        sampleCar(cars[id], id, step / stepsPerSecond)
        return cars[id]
    }

    try {
        const { links, startedAtMs, elapsedMs, skipped } = await runDistribution({
            count: size, durationMs, migrate, sample, mode: 'adaptive', fault: 'clean',
            reserveRates, reserveHz, recovery: true, display: true, selective: true, metrics: probe, transportProbe: probe
        })
        return {
            size, scenario, startedAtMs, elapsedMs, skipped, links, reserveRates, reserveHz,
            relay, ...probe.report(migrate)
        }
    } catch (error) {
        // Исключения браузера могут содержать адрес сервера и параметры ICE.
        if (error instanceof TurnRoomError) throw error
        throw new TurnRoomError('connection')
    } finally {
        probe.stopConnecting()
    }
}
