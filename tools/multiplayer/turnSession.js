import { nodeCount } from './distributionFeed.js'
import { createEndpoint } from './rtcLink.js'

const errors = {
    route: 'Не подтверждена выбранная пара WebRTC или закрыт канал',
    stats: 'Нет счётчиков трафика WebRTC',
    counters: 'Некорректное изменение счётчиков WebRTC',
    sequence: 'Не найдена отправка игрового пакета',
    keys: 'Нужен один ключ TURN на каждую пару',
    credentials: 'Ожидался один адрес TURN UDP с ключом на пару',
    limit: 'Измерение остановлено по порогу трафика',
    handover: 'Не состоялась смена хоста',
    delivery: 'Нет принятых состояний на игровом маршруте',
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

async function readTransport({ pc, events, snapshots }, relay) {
    const stats = await pc.getStats()
    const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
    const pair = stats.get(transport?.selectedCandidatePairId)
    const local = stats.get(pair?.localCandidateId)
    const remote = stats.get(pair?.remoteCandidateId)
    const expected = relay ? 'relay' : 'host'
    if (pc.connectionState !== 'connected' || events.readyState !== 'open' || snapshots.readyState !== 'open'
        || pair?.state !== 'succeeded' || local?.candidateType !== expected || remote?.candidateType !== expected
        || (relay && local.relayProtocol !== 'udp')) {
        throw new TurnRoomError('route')
    }

    const { bytesSent, bytesReceived } = transport
    if (!Number.isSafeInteger(bytesSent) || !Number.isSafeInteger(bytesReceived)) {
        throw new TurnRoomError('stats')
    }

    return { bytesSent, bytesReceived, rtt: pair.currentRoundTripTime }
}

export class TurnSession {
    #relay
    #previous
    #first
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

    constructor(id, peer, server) {
        this.id = id
        this.peer = peer
        this.#relay = Boolean(server)
        this.endpoint = server ? createEndpoint([server], 'relay') : createEndpoint()
    }

    async sample(timeMs) {
        const current = await readTransport(this.endpoint, this.#relay)
        current.timeMs = timeMs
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
