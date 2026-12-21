import { nowMs } from '../../src/simulation/clock'
import { createEndpoint } from './rtcLink.js'
import { readSnapshot, snapshotBytes, writeSnapshot } from './grChannelPacket'
import { connectGrPair } from './grChannelSignal'
import { type DriveEvent, type DriveSnapshot, isDriveEvent } from './grDriveTypes'

type ChannelOptions = {
    role: 'host' | 'guest'
    room: string
    onStatus(message: string): void
    onReady(offsetMs: number): void
    onClock(offsetMs: number): void
    onSnapshot(snapshot: DriveSnapshot): void
    onEvent(event: DriveEvent): void
    onClose(reason: string): void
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

export function startGrChannel(options: ChannelOptions) {
    const { pc, events, snapshots } = createEndpoint()
    const signaling = new AbortController()
    const packet = new DataView(new ArrayBuffer(snapshotBytes))
    const samples: { rtt: number, offset: number }[] = []
    const allowSnapshot = receiveLimit(180)
    const allowEvent = receiveLimit(180)
    const encoder = new TextEncoder()
    let closed = false
    let connected = false
    let previous: DriveSnapshot | null = null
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

    function sendSnapshot(snapshot: DriveSnapshot) {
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

    function sendEvent(event: DriveEvent) {
        if (connected) send(event)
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
        const offsetMs = options.role === 'host' ? 0 : best.offset
        if (connected) {
            options.onClock(offsetMs)
        } else {
            clearTimeout(timeout)
            signaling.abort()
            connected = true
            sampleAt = performance.now()
            options.onStatus('Соединение WebRTC установлено')
            options.onReady(offsetMs)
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
    connectGrPair(pc, options, signaling.signal, fail).catch(error => {
        if (!signaling.signal.aborted) fail(error.message)
    })
    return { close, sendSnapshot, sendEvent, stats }
}
