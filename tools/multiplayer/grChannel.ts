import { isPaintId, validNickname, type DriverProfile } from '../../src/profile'
import { driveRoute } from '../../src/multiplayer/availability'
import { nowMs } from '../../src/simulation/clock'
import { createEndpoint } from './rtcLink.js'
import { batchCapacity, ForwardBudget } from './forwardBudget.js'
import { flatProtocol, trackProtocol } from './grChannelPacket'
import { connectGrPair } from './grChannelSignal'
import { createTurnRenewal, snapshotProbe } from './grTurnRenewal'
import type { TurnAttempt } from './grTurn'
import type { DriveEvent, DriveSnapshot } from './grDriveTypes'
import type { PairCallbacks, PairChannel } from '../../src/multiplayer/types'
import type { IceMetrics } from '../../src/multiplayer/iceMetrics'

const turnTimeoutMs = 10000

type Protocol<S, E> = {
    invitation: string
    peerClock?: boolean
    batch?: boolean
    queueLimit?: number
    forwardBytes?: number
    snapshotBytes: number
    readSnapshot(data: unknown): S | null
    writeSnapshot(packet: DataView, snapshot: S): boolean
    isDriveEvent(value: unknown): value is E
}

export type Endpoint = ReturnType<typeof createEndpoint>

export type Tunnel = {
    sendMessage(data: string): void
    sendPacket(data: Uint8Array<ArrayBuffer> | ArrayBuffer): boolean
    onMessage?(data: string): void
    onPacket?(data: ArrayBuffer): void
}

type SnapshotHeader = Pick<DriveSnapshot, 'generation' | 'sequence' | 'step'>
export type RoomConnection = {
    ice: IceMetrics
    slot: number
    peer: number
    turnEnabled: boolean
    turnPreferredSlot?: number
    turnDeadline?: number
    turnJoining?: boolean
    extendEntry?(extraMs: number): void
    onTurnAvailable(): void
}
type ChannelOptions<S, E> = Partial<RoomConnection> & Omit<PairCallbacks, 'track' | 'onSnapshot' | 'onEvent' | 'onClock'> & {
    onClock(offsetMs: number, rttMs: number): void
    onSnapshot(snapshot: S): void
    onEvent(event: E): void
    onRoom?(message: unknown): void
    onProfile?(profile: DriverProfile): void
    onTransit?(data: ArrayBuffer): void
    tunnel?: Tunnel
    traffic?: ChannelTraffic
    endpoint?: Endpoint
    profiles?: boolean
}

export class ChannelTraffic {
    sentBytes = 0
    receivedBytes = 0
    private queue = 0
    private batches = 0
    private requested = 0
    private missed = 0
    private sampleAt = performance.now()
    private txBytesPerSecond: number | null = null
    private rxBytesPerSecond: number | null = null

    recordBatch(queue: number, requested: number, sent: number) {
        this.queue += Math.min(1, queue)
        this.batches++
        this.requested += requested
        this.missed += requested - sent
    }

    takePressure() {
        if (!this.batches) return
        const pressure = { queue: this.queue / this.batches, missed: this.missed / this.requested }
        this.queue = this.batches = this.requested = this.missed = 0
        return pressure
    }

    stats(now: number) {
        const elapsed = now - this.sampleAt
        if (elapsed >= 1000) {
            this.txBytesPerSecond = this.sentBytes * 1000 / elapsed
            this.rxBytesPerSecond = this.receivedBytes * 1000 / elapsed
            this.sampleAt = now
            this.sentBytes = this.receivedBytes = 0
        }
        return { txBytesPerSecond: this.txBytesPerSecond, rxBytesPerSecond: this.rxBytesPerSecond }
    }
}

function receiveLimit(perSecond: number) {
    let start = performance.now()
    let count = 0
    return () => {
        const time = performance.now()
        if (time - start >= 1000) {
            start = time
            count = 0
        }
        return ++count <= perSecond
    }
}

export function startGrChannel(options: ChannelOptions<DriveSnapshot, DriveEvent>) {
    return startChannel(options, flatProtocol)
}

export function startTrackChannel(options: PairCallbacks): PairChannel {
    const room = driveRoute(options.track, options.room)
    return startChannel({ ...options, profiles: true, room }, trackProtocol(options.track))
}

export function startChannel<S extends SnapshotHeader, E extends object>(options: ChannelOptions<S, E>,
    protocol: Protocol<S, E>) {

    const { snapshotBytes, writeSnapshot, readSnapshot, isDriveEvent } = protocol
    const { tunnel } = options
    const traffic = tunnel ? undefined : options.traffic
    let endpoint = tunnel ? undefined : options.endpoint ?? createEndpoint()
    let relay = false
    let signaled = false
    let directFailure: ((reason: string) => void) | undefined
    let relayFailure: ((reason: string) => void) | undefined
    let turn: TurnAttempt | undefined
    let renewal: ReturnType<typeof createTurnRenewal> | undefined
    let pendingEvents: { data: string, size: number }[] | undefined
    let pendingBytes = 0
    const signaling = new AbortController()
    const packet = new DataView(new ArrayBuffer(snapshotBytes))
    const forwardBytes = protocol.forwardBytes ?? snapshotBytes
    const queueLimit = protocol.queueLimit ?? 4 * snapshotBytes
    const budget = new ForwardBudget(queueLimit, snapshotBytes, forwardBytes)
    const capacity = protocol.batch ? batchCapacity(forwardBytes) : 1
    const buffer = new ArrayBuffer(forwardBytes * capacity)
    const blocks = Array.from({ length: capacity }, (_, index) =>
        new DataView(buffer, index * forwardBytes, forwardBytes))
    const packets = blocks.map((_, index) => new Uint8Array(buffer, 0, (index + 1) * forwardBytes))
    const eventLimit = protocol.batch ? options.onTransit ? 24576 : 8192 : 4096
    const samples: { rtt: number, offset: number }[] = []
    const allowSnapshot = receiveLimit(protocol.batch ? 180 * (1 + Math.ceil(14 / capacity)) : 180)
    const allowTransit = receiveLimit(540)
    const allowEvent = receiveLimit(180)
    const encoder = new TextEncoder()
    let closed = false
    let connected = false
    let previous: S | null = null
    let driverProfile: DriverProfile | undefined
    let opponentProfile: DriverProfile | undefined
    let rttMs: number | null = null
    let pingAt: number | null = null
    let pendingPing: number | null = null
    let heartbeat: number | undefined
    let turnTimeout: number | undefined
    let sent = 0
    let received = 0
    let txHz = 0
    let rxHz = 0
    let dropped = 0
    let queueBytes = 0
    let sampleAt = performance.now()
    const timeout = window.setTimeout(() => fail('За три минуты второй водитель не подключился'), 180000)

    function close(reason: 'channel' | 'signal' | 'closed' | 'cancelled' | 'drop' = connected ? 'closed' : 'cancelled') {
        if (closed) return
        closed = true
        connected = false
        opponentProfile = undefined
        rttMs = null
        txHz = rxHz = sent = received = 0
        clearTimeout(timeout)
        clearTimeout(turnTimeout)
        clearInterval(heartbeat)
        renewal?.close(reason === 'drop')
        pendingEvents = undefined
        pendingBytes = 0
        signaling.abort()
        if (tunnel) tunnel.onMessage = tunnel.onPacket = undefined
        closeEndpoint(reason)
    }

    function closeEndpoint(reason: Parameters<IceMetrics['end']>[1]) {
        if (!endpoint) return
        options.ice?.end(endpoint.pc, reason)
        dispose(endpoint)
    }

    function dispose({ pc, events, snapshots }: Endpoint) {
        pc.onconnectionstatechange = events.onmessage = snapshots.onmessage = null
        for (const channel of [events, snapshots]) {
            channel.onopen = channel.onclose = channel.onerror = null
            channel.close()
        }
        pc.close()
    }

    function fail(reason: string, code?: 'initialConnectionFailed', stage: 'signal' | 'channel' = signaled ? 'channel' : 'signal') {
        if (closed) return
        close(connected ? 'drop' : stage)
        options.onClose(reason, code)
    }

    function connectionFailed(reason: string) {
        if (closed || renewal?.waitingForCommit()) return
        if (!connected && relay && relayFailure) {
            relayFailure(reason)
        } else if (!connected && !relay && directFailure && (options.role === 'host' || heartbeat === undefined)) {
            clearInterval(heartbeat)
            heartbeat = undefined
            pingAt = null
            directFailure(reason)
        } else fail(reason, connected || relay ? undefined : 'initialConnectionFailed', 'channel')
    }

    function stats() {
        const time = performance.now()
        const elapsed = time - sampleAt
        if (elapsed >= 1000) {
            txHz = Math.round(sent * 1000 / elapsed)
            rxHz = Math.round(received * 1000 / elapsed)
            sampleAt = time
            sent = received = 0
        }
        return { connected, rttMs, txHz, rxHz, dropped, queueBytes, bytes: snapshotBytes }
    }

    function recordQueue() {
        if (endpoint) {
            queueBytes = Math.max(queueBytes, endpoint.snapshots.bufferedAmount + endpoint.events.bufferedAmount + pendingBytes)
        }
    }

    function trySendPacket(packet: Uint8Array<ArrayBuffer> | ArrayBuffer) {
        try {
            if (tunnel) return tunnel.sendPacket(packet)
            endpoint!.snapshots.send(packet)
            if (traffic) traffic.sentBytes += packet.byteLength
        } catch {
            return false
        }
        recordQueue()
        return true
    }

    function sendTransit(packet: Uint8Array<ArrayBuffer>) {
        if (!connected || !endpoint || !options.onTransit) return false
        return endpoint.snapshots.bufferedAmount + packet.byteLength <= 2 * queueLimit + 128
            && trySendPacket(packet)
    }

    function trySendSnapshot(snapshot: S) {
        if (!connected) return false
        if (!writeSnapshot(packet, snapshot)) {
            fail('Состояние машины вне диапазона снимка')
            return false
        }

        if ((endpoint?.snapshots.bufferedAmount ?? 0) + snapshotBytes <= queueLimit && trySendPacket(packet.buffer)) {
            sent++
            return true
        }
        dropped++
        return false
    }

    function sendSnapshot(snapshot: S) {
        const queued = endpoint?.snapshots.bufferedAmount ?? 0
        const ok = trySendSnapshot(snapshot)
        traffic?.recordBatch(queued / queueLimit, 1, Number(ok))
        return ok
    }

    function sendSnapshots(host: S, states: S[]) {
        const queued = endpoint?.snapshots.bufferedAmount ?? 0
        const available = budget.capacity(queued)
        if (!trySendSnapshot(host)) {
            dropped += states.length
            traffic?.recordBatch(queued / queueLimit, states.length + 1, 0)
            return 0
        }

        const limit = Math.min(states.length, available - 1)
        let accepted = 0
        while (accepted < limit) {
            const count = Math.min(capacity, limit - accepted)
            for (let i = 0; i < count; i++) {
                if (!writeSnapshot(blocks[i], states[accepted + i])) {
                    fail('Состояние машины вне диапазона снимка')
                    return accepted
                }
            }
            if (!trySendPacket(packets[count - 1])) break
            accepted += count
        }
        sent += accepted
        dropped += states.length - accepted
        traffic?.recordBatch(queued / queueLimit, states.length + 1, accepted + 1)
        return accepted
    }

    function receivePacket(data: unknown) {
        if (traffic && data instanceof ArrayBuffer) traffic.receivedBytes += data.byteLength
        if (connected && options.onTransit && data instanceof ArrayBuffer && data.byteLength % 2) {
            if (data.byteLength <= 1120 && allowTransit()) options.onTransit(data)
            return
        }
        if (!connected || !allowSnapshot()) return
        if (protocol.batch) {
            if (!(data instanceof ArrayBuffer) || !data.byteLength) return fail('Неверный размер пакета снимков')
            const size = data.byteLength === snapshotBytes ? snapshotBytes : forwardBytes
            if (data.byteLength > buffer.byteLength || data.byteLength % size) return fail('Неверный размер пакета снимков')
            for (let i = 0; i < data.byteLength; i += size) {
                const next = readSnapshot(data.byteLength === size ? data : data.slice(i, i + size))
                if (!next) return fail('Неверный поток снимков')
                received++
                options.onSnapshot(next)
            }
            return
        }
        const next = readSnapshot(data)
        if (!next) return fail('Неверный поток снимков')
        if (previous) {
            if (next.generation < previous.generation) return
            if (next.generation === previous.generation) {
                if (next.sequence <= previous.sequence || next.step <= previous.step) return
                dropped += next.sequence - previous.sequence - 1
            }
        }
        previous = next
        received++
        options.onSnapshot(next)
    }

    function send(message: object) {
        const data = JSON.stringify(message)
        const size = encoder.encode(data).length
        if (size > eventLimit || (endpoint?.events.bufferedAmount ?? 0) + pendingBytes + size > eventLimit * 4) {
            fail('Переполнена очередь событий')
            return false
        }
        if (pendingEvents) {
            pendingEvents.push({ data, size })
            pendingBytes += size
            recordQueue()
            return true
        }
        return sendData(data, size)
    }

    function sendData(data: string, size: number) {
        try {
            if (tunnel) tunnel.sendMessage(data)
            else endpoint!.events.send(data)
            if (traffic) traffic.sentBytes += size
            recordQueue()
            return true
        } catch {
            fail('Не удалось отправить событие WebRTC')
            return false
        }
    }

    function replace(next: Endpoint) {
        const previous = endpoint!
        const queued = pendingEvents!
        pendingEvents = undefined
        pendingBytes = 0
        endpoint = next
        options.ice?.replace(previous.pc, next.pc)
        listen(next)
        dispose(previous)
        for (const { data, size } of queued) {
            if (!sendData(data, size)) return false
        }
        return true
    }

    function sendEvent(event: E) {
        if (connected) send(event)
    }

    function sendProfile() {
        if (!options.profiles || !connected || !driverProfile) return
        const { nickname, color } = driverProfile
        send({ type: 'profile', nickname, color })
    }

    function setDriverProfile(profile: DriverProfile) {
        driverProfile = profile
        sendProfile()
    }

    function ping() {
        if (pingAt !== null) {
            if (nowMs() - pingAt >= (tunnel ? 2000 : 15000)) fail('Нет ответа по WebRTC')
            return
        }
        pingAt = nowMs()
        send({ type: 'ping', time: pingAt })
    }

    function acceptPong(time: number, remote: number, arrival: number) {
        if (pingAt === null || time !== pingAt || !Number.isFinite(remote)) return fail('Неверный ответ часов')
        pingAt = null
        rttMs = Math.max(0, arrival - time)
        if (endpoint) options.ice?.clock(endpoint.pc, rttMs)
        samples.push({ rtt: rttMs, offset: remote - (time + arrival) / 2 })
        if (samples.length > 10) samples.shift()
        const best = samples.reduce((a, b) => a.rtt <= b.rtt ? a : b)
        const offsetMs = options.role === 'host' && !protocol.peerClock ? 0 : best.offset
        if (connected) {
            options.onClock(offsetMs, rttMs)
        } else {
            clearTimeout(timeout)
            clearTimeout(turnTimeout)
            if (turn?.route && endpoint && (turn.route.renewable || turn.route.expiresAt !== undefined)) {
                renewal = createTurnRenewal({
                    role: options.role, route: turn.route, traffic,
                    stun: turn.route.stun,
                    pause: () => { pendingEvents = [] },
                    replace, dispose,
                    onRenewal: applied => options.ice?.renewal(applied),
                    access: (status, httpStatus) => options.ice?.access(status, httpStatus), send, fail,
                })
            }
            signaling.abort()
            directFailure = relayFailure = undefined
            connected = true
            if (endpoint) options.ice?.ready(endpoint.pc)
            sampleAt = performance.now()
            options.onStatus('Соединение WebRTC установлено')
            options.onReady(offsetMs)
            sendProfile()
        }
    }

    function handshake() {
        if (heartbeat !== undefined || closed) return
        if (endpoint && (endpoint.events.readyState !== 'open' || endpoint.snapshots.readyState !== 'open')) return
        heartbeat = window.setInterval(ping, 1000)
        ping()
        if (pendingPing !== null) send({ type: 'pong', time: pendingPing, remote: nowMs() })
    }

    function receiveMessage(data: unknown) {
        const arrival = nowMs()
        if (!allowEvent() || typeof data !== 'string' || data.length > eventLimit) return fail('Неверный поток событий')
        if (traffic) traffic.receivedBytes += encoder.encode(data).length
        let message
        try {
            message = JSON.parse(data)
        } catch {
            return fail('Повреждённое событие WebRTC')
        }
        if (message?.type === 'ping' && Number.isFinite(message.time)) {
            if (heartbeat === undefined) pendingPing = message.time
            else send({ type: 'pong', time: message.time, remote: arrival })
        } else if (message?.type === 'pong') {
            acceptPong(message.time, message.remote, arrival)
        } else if (connected && renewal && message?.type === 'turnRenewal') {
            void renewal.receive(message)
        } else if (connected && options.profiles && message?.type === 'profile') {
            const { nickname, color } = message
            if (!validNickname(nickname) || !isPaintId(color)) return fail('Неверный профиль водителя')
            opponentProfile = { nickname, color }
            options.onProfile?.(opponentProfile)
        } else if (connected && message?.type === 'room' && options.onRoom) {
            options.onRoom(message.payload)
        } else if (connected && isDriveEvent(message)) {
            options.onEvent(message)
        } else {
            fail('Неизвестное событие заезда')
        }
    }

    function listen({ pc, events, snapshots }: Endpoint) {
        if (!connected) options.ice?.start(pc, options.slot!, options.peer!, relay)
        const active = () => !closed && endpoint?.pc === pc
        events.onmessage = event => { if (active()) receiveMessage(event.data) }
        snapshots.onmessage = event => {
            if (!active()) return
            if (renewal && event.data === snapshotProbe) {
                if (traffic) traffic.receivedBytes += snapshotProbe.length
                return
            }
            receivePacket(event.data)
        }
        for (const channel of [events, snapshots]) {
            channel.onopen = () => { if (active()) handshake() }
            channel.onclose = () => { if (active()) connectionFailed('Канал WebRTC закрыт') }
            channel.onerror = () => { if (active()) connectionFailed('Связь по WebRTC прервана') }
        }
        pc.onconnectionstatechange = () => {
            if (active() && pc.connectionState === 'failed') {
                connectionFailed(relay ? 'Нет соединения через TURN' : 'Нет прямого соединения WebRTC')
            }
        }
    }

    function switchToTurn(current: TurnAttempt, stun: RTCIceServer[], failed: (reason: string) => void) {
        const { iceServers } = current.route!
        const replacement = iceServers ? createEndpoint(iceServers, 'relay') : createEndpoint(stun)
        closeEndpoint('channel')
        clearInterval(heartbeat)
        clearTimeout(turnTimeout)
        heartbeat = undefined
        pingAt = null
        endpoint = replacement
        turn = current
        relayFailure = failed
        relay = true
        signaled = false
        pendingPing = null
        directFailure = undefined
        turnTimeout = window.setTimeout(() => failed('Истекло время подключения через TURN'), turnTimeoutMs)
        current.signal.addEventListener('abort', () => {
            if (signaling.signal.aborted || endpoint !== replacement) return
            clearTimeout(turnTimeout)
            clearInterval(heartbeat)
            heartbeat = undefined
            closeEndpoint('channel')
            endpoint = undefined
        }, { once: true })
        listen(endpoint)
        return endpoint.pc
    }

    if (tunnel) {
        tunnel.onMessage = receiveMessage
        tunnel.onPacket = receivePacket
        queueMicrotask(handshake)
    } else if (endpoint) {
        listen(endpoint)
        connectGrPair(endpoint.pc, options, protocol.invitation, signaling.signal, {
            fail: (reason, code) => fail(reason, code, code ? 'channel' : 'signal'),
            connectionFailed, switchToTurn,
            exchanging: () => { signaled = true },
            onDirectFailure: handler => { directFailure = handler },
        }).catch(error => {
            if (!signaling.signal.aborted) fail(error.message)
        })
    }
    function sendRoom(payload: unknown) {
        return connected && !!options.onRoom && send({ type: 'room', payload })
    }

    return {
        close, sendSnapshot, sendSnapshots, sendEvent, sendRoom, sendTransit, stats, setDriverProfile,
        expire: () => close(signaled ? 'channel' : 'signal'),
        get opponentProfile() { return opponentProfile },
    }
}
