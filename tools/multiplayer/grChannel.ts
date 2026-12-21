import { isPaintId, validNickname, type DriverProfile } from '../../src/profile'
import { driveRoute } from '../../src/multiplayer/availability'
import { nowMs } from '../../src/simulation/clock'
import { createEndpoint } from './rtcLink.js'
import { flatProtocol, trackProtocol } from './grChannelPacket'
import { connectGrPair } from './grChannelSignal'
import type { DriveEvent, DriveSnapshot } from './grDriveTypes'
import type { PairCallbacks, PairChannel } from '../../src/multiplayer/types'

type Protocol<S, E> = {
    invitation: string
    peerClock?: boolean
    snapshotBytes: number
    readSnapshot(data: unknown): S | null
    writeSnapshot(packet: DataView, snapshot: S): boolean
    isDriveEvent(value: unknown): value is E
}

export type Endpoint = ReturnType<typeof createEndpoint>

type SnapshotHeader = Pick<DriveSnapshot, 'generation' | 'sequence' | 'step'>
type ChannelOptions<S, E> = Omit<PairCallbacks, 'track' | 'onSnapshot' | 'onEvent'> & {
    onSnapshot(snapshot: S): void
    onEvent(event: E): void
    onRoom?(message: unknown): void
    onProfile?(profile: DriverProfile): void
    endpoint?: Endpoint
    profiles?: boolean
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
    return startChannel({ ...options, profiles: true, room }, trackProtocol)
}

export function startChannel<S extends SnapshotHeader, E extends object>(options: ChannelOptions<S, E>,
    protocol: Protocol<S, E>) {

    const { snapshotBytes, writeSnapshot, readSnapshot, isDriveEvent } = protocol
    const { pc, events, snapshots } = options.endpoint ?? createEndpoint()
    const signaling = new AbortController()
    const packet = new DataView(new ArrayBuffer(snapshotBytes))
    const samples: { rtt: number, offset: number }[] = []
    const allowSnapshot = receiveLimit(180)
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
    let sent = 0
    let received = 0
    let txHz = 0
    let rxHz = 0
    let dropped = 0
    let queueBytes = 0
    let sampleAt = performance.now()
    const timeout = window.setTimeout(() => fail('За три минуты второй водитель не подключился'), 180000)

    function close() {
        if (closed) return
        closed = true
        connected = false
        opponentProfile = undefined
        rttMs = null
        txHz = rxHz = sent = received = 0
        clearTimeout(timeout)
        clearInterval(heartbeat)
        signaling.abort()
        pc.onconnectionstatechange = events.onmessage = snapshots.onmessage = null
        for (const channel of [events, snapshots]) {
            channel.onopen = channel.onclose = channel.onerror = null
            channel.close()
        }
        pc.close()
    }

    function fail(reason: string) {
        if (closed) return
        close()
        options.onClose(reason)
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
        queueBytes = Math.max(queueBytes, snapshots.bufferedAmount + events.bufferedAmount)
    }

    function sendSnapshot(snapshot: S) {
        if (!connected) return
        if (!writeSnapshot(packet, snapshot)) return fail('Состояние машины вне диапазона снимка')
        if (snapshots.bufferedAmount >= snapshotBytes * 4) {
            dropped++
            return
        }
        try {
            snapshots.send(packet.buffer)
            recordQueue()
            sent++
        } catch {
            dropped++
        }
    }

    snapshots.onmessage = ({ data }) => {
        if (!connected || !allowSnapshot()) return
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
        if (size > 4096 || events.bufferedAmount + size > 16384) return fail('Переполнена очередь событий')
        try {
            events.send(data)
            recordQueue()
        } catch {
            fail('Не удалось отправить событие WebRTC')
        }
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
            if (nowMs() - pingAt >= 15000) fail('Нет ответа по WebRTC 15 с')
            return
        }
        pingAt = nowMs()
        send({ type: 'ping', time: pingAt })
    }

    function acceptPong(time: number, remote: number, arrival: number) {
        if (pingAt === null || time !== pingAt || !Number.isFinite(remote)) return fail('Неверный ответ часов')
        pingAt = null
        rttMs = Math.max(0, arrival - time)
        samples.push({ rtt: rttMs, offset: remote - (time + arrival) / 2 })
        if (samples.length > 10) samples.shift()
        const best = samples.reduce((a, b) => a.rtt <= b.rtt ? a : b)
        const offsetMs = options.role === 'host' && !protocol.peerClock ? 0 : best.offset
        if (connected) {
            options.onClock(offsetMs)
        } else {
            clearTimeout(timeout)
            signaling.abort()
            connected = true
            sampleAt = performance.now()
            options.onStatus('Соединение WebRTC установлено')
            options.onReady(offsetMs)
            sendProfile()
        }
    }

    function handshake() {
        if (heartbeat !== undefined || events.readyState !== 'open' || snapshots.readyState !== 'open') return
        heartbeat = window.setInterval(ping, 1000)
        ping()
        if (pendingPing !== null) send({ type: 'pong', time: pendingPing, remote: nowMs() })
    }

    events.onmessage = ({ data }) => {
        const arrival = nowMs()
        if (!allowEvent() || typeof data !== 'string' || data.length > 4096) return fail('Неверный поток событий')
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

    for (const channel of [events, snapshots]) {
        channel.onopen = handshake
        channel.onclose = () => fail('Канал WebRTC закрыт')
        channel.onerror = () => fail('Связь по WebRTC прервана')
    }
    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') fail('Нет прямого соединения WebRTC')
    }
    connectGrPair(pc, options, protocol.invitation, signaling.signal, fail).catch(error => {
        if (!signaling.signal.aborted) fail(error.message)
    })
    function sendRoom(payload: unknown) {
        if (connected && options.onRoom) send({ type: 'room', payload })
    }

    return {
        close, sendSnapshot, sendEvent, sendRoom, stats, setDriverProfile,
        get opponentProfile() { return opponentProfile },
    }
}
