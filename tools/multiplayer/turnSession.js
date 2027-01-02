import { nodeCount } from './distributionFeed.js'
import { createEndpoint } from './rtcLink.js'

const errors = {
    route: 'Не подтверждена выбранная пара WebRTC или закрыт канал',
    stats: 'Нет счётчиков трафика WebRTC',
    counters: 'Некорректное изменение счётчиков WebRTC',
    sequence: 'Не найдена отправка игрового пакета',
    keys: 'Нужен один ключ TURN на каждую пару',
    credentials: 'Ожидался один адрес TURN выбранного транспорта с ключом на пару',
    limit: 'Измерение остановлено по порогу трафика',
    handover: 'Не состоялась смена хоста',
    delivery: 'Нет принятых состояний на игровом маршруте',
    standby: 'На резервную связь отправлен игровой пакет',
    settings: 'Некорректные параметры комнаты',
    connection: 'Не удалось открыть или измерить соединения WebRTC'
}

export class TurnRoomError extends Error {
    constructor(code) {
        super(Object.hasOwn(errors, code) ? errors[code] : errors.connection)
    }
}

function role(id, host) {
    if (id === host) return 'host'
    return id < nodeCount ? 'backup' : 'player'
}

const knownStates = new Set([
    'new', 'connecting', 'connected', 'completed', 'checking', 'disconnected', 'failed', 'closed', 'open', 'closing',
    'frozen', 'waiting', 'in-progress', 'succeeded', 'host', 'srflx', 'prflx', 'relay', 'udp', 'tcp', 'tls'
])

function safeState(value) {
    if (value == null) return 'нет'
    return knownStates.has(value) ? value : 'неизвестно'
}

function recordRelayPort(ports, port) {
    if (Number.isInteger(port) && port >= 49152 && port <= 50175) ports.add(port)
}

async function readTransport({ pc, events, snapshots }, expectedRelay, id, peer, requireExchange, tlsPorts) {
    const stats = await pc.getStats()
    const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
    const pair = stats.get(transport?.selectedCandidatePairId)
    const local = stats.get(pair?.localCandidateId)
    const remote = stats.get(pair?.remoteCandidateId)
    const localType = local?.candidateType
    const remoteType = remote?.candidateType
    const relayProtocol = local?.relayProtocol ?? null
    if (tlsPorts) {
        for (const candidate of stats.values()) {
            if (candidate.type === 'local-candidate' && candidate.candidateType === 'relay') {
                recordRelayPort(tlsPorts.stats, candidate.port)
            }
        }
        if (localType === 'relay' && relayProtocol === 'tls') recordRelayPort(tlsPorts.selected, local.port)
    }

    // До доставки trickle-кандидата проверка ICE может обнаружить удалённый адрес как prflx.
    const matchingRelay = relayProtocol === expectedRelay
        || (expectedRelay === 'udp' && relayProtocol === null && local?.protocol === 'udp')
    const validCandidates = expectedRelay
        ? localType === 'relay' && (remoteType === 'relay' || remoteType === 'prflx') && matchingRelay
        : localType === 'host' && remoteType === 'host'
    const connected = pc.connectionState === 'connected' && events.readyState === 'open' && snapshots.readyState === 'open'
    const { bytesSent, bytesReceived } = transport ?? {}
    const counters = Number.isSafeInteger(bytesSent) && bytesSent >= 0
        && Number.isSafeInteger(bytesReceived) && bytesReceived >= 0
    const iceReady = pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'
    // Chrome может продолжать проверять уже выбранную пару. Счётчики транспорта заменяют
    // только отсутствующие поля пары, но не нулевое или некорректное значение.
    const sent = pair?.bytesSent ?? bytesSent
    const received = pair?.bytesReceived ?? bytesReceived
    const exchanged = Number.isSafeInteger(sent) && sent > 0 && Number.isSafeInteger(received) && received > 0
    const activePair = pair?.state === 'succeeded' || (pair?.state === 'in-progress' && iceReady && exchanged)
    const route = connected && (!expectedRelay || iceReady) && activePair && validCandidates
        && (!requireExchange || (iceReady && exchanged))
    if (!route || !counters) {
        const error = new TurnRoomError(route ? 'stats' : 'route')
        error.message += `. Сторона ${id} → ${peer}, связь ${safeState(pc.connectionState)}, `
            + `ICE ${safeState(pc.iceConnectionState)}, каналы ${safeState(events.readyState)}/${safeState(snapshots.readyState)}, `
            + `пара ${safeState(pair?.state)}, local ${safeState(localType)}, remote ${safeState(remoteType)}, `
            + `protocol ${safeState(local?.protocol)}, relayProtocol ${safeState(relayProtocol)}, `
            + `счётчики ${counters ? 'есть' : 'нет'}, двусторонний обмен ${exchanged ? 'есть' : 'нет'}`
        throw error
    }

    return {
        bytesSent, bytesReceived, rtt: pair.currentRoundTripTime, pairState: pair.state,
        localType, remoteType, relayProtocol: expectedRelay ? relayProtocol : null
    }
}

export class TurnSession {
    #expectedRelay
    #tlsPorts
    #previous
    #first
    #sawInProgress = false
    #transportChecks = 0
    #rttSum = 0
    #rttSamples = 0
    #delay
    #variation = 0
    #pending = new Map()
    #sentStates = 0
    #receivedStates = 0
    #sent = 0
    #received = 0
    accepted = 0
    queueDrops = 0
    budgetDrops = 0
    peakSendBps = 0
    peakReceiveBps = 0

    constructor(id, peer, server, tlsPorts) {
        this.id = id
        this.peer = peer
        this.#tlsPorts = tlsPorts
        this.#expectedRelay = server ? (tlsPorts ? 'tls' : 'udp') : null
        this.endpoint = server ? createEndpoint([server], 'relay') : createEndpoint()
        if (tlsPorts) {
            this.endpoint.pc.addEventListener('icecandidate', ({ candidate }) => {
                if (candidate?.type === 'relay') recordRelayPort(tlsPorts.events, candidate.port)
            })
        }
    }

    readTransport(requireExchange) {
        return readTransport(this.endpoint, this.#expectedRelay, this.id, this.peer, requireExchange, this.#tlsPorts)
    }

    recordSample(timeMs, current) {
        this.#transportChecks++
        current.timeMs = timeMs
        if (current.pairState === 'in-progress') this.#sawInProgress = true
        if (Number.isFinite(current.rtt)) {
            this.#rttSum += current.rtt * 1000
            this.#rttSamples++
        }

        const previous = this.#previous
        this.#previous = current
        if (!previous) {
            this.#first = current
            return 0
        }

        const perSecond = 1000 / (timeMs - previous.timeMs)
        const sent = (current.bytesSent - previous.bytesSent) * perSecond
        const received = (current.bytesReceived - previous.bytesReceived) * perSecond
        if (!Number.isFinite(sent) || !Number.isFinite(received) || sent < 0 || received < 0) {
            throw new TurnRoomError('counters')
        }
        this.peakSendBps = Math.max(this.peakSendBps, sent)
        this.peakReceiveBps = Math.max(this.peakReceiveBps, received)
        return sent
    }

    sent(sequence, count) {
        this.#pending.set(sequence, { time: performance.now(), count })
        this.#sent++
        this.#sentStates += count
    }

    received(sender, sequence) {
        const message = sender.#pending.get(sequence)
        if (!message) throw new TurnRoomError('sequence')
        sender.#pending.delete(sequence)

        const delay = performance.now() - message.time
        if (this.#received) this.#variation += Math.abs(delay - this.#delay)
        this.#delay = delay
        this.#received++
        this.#receivedStates += message.count
    }

    report(sender, host) {
        const perSecond = 1000 / (this.#previous.timeMs - this.#first.timeMs)
        return {
            id: this.id, peer: this.peer, role: role(this.id, 0), finalRole: role(this.id, host),
            localType: this.#first.localType, remoteType: this.#first.remoteType, relayProtocol: this.#first.relayProtocol,
            transportChecks: this.#transportChecks,
            pairState: this.#first.pairState, finalPairState: this.#previous.pairState, sawInProgress: this.#sawInProgress,
            avgSendBps: (this.#previous.bytesSent - this.#first.bytesSent) * perSecond,
            avgReceiveBps: (this.#previous.bytesReceived - this.#first.bytesReceived) * perSecond,
            peakSendBps: this.peakSendBps, peakReceiveBps: this.peakReceiveBps,
            rttMs: this.#rttSamples ? this.#rttSum / this.#rttSamples : null,
            jitterMs: this.#received > 1 ? this.#variation / (this.#received - 1) : null,
            sent: this.#sent, received: this.#received, lost: sender.#sent - this.#received,
            sentStates: this.#sentStates, receivedStates: this.#receivedStates,
            lostStates: sender.#sentStates - this.#receivedStates,
            accepted: this.accepted, queueDrops: this.queueDrops, budgetDrops: this.budgetDrops
        }
    }
}
