const queueLimit = 16 * 1024
export const connectionTimeoutMs = 20000

export function createEndpoint(iceServers = [], iceTransportPolicy = 'all') {
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy })
    try {
        const events = pc.createDataChannel('events', { negotiated: true, id: 0, ordered: true })
        const snapshots = pc.createDataChannel('snapshots', {
            negotiated: true, id: 1, ordered: false, maxRetransmits: 0
        })
        snapshots.binaryType = 'arraybuffer'
        return { pc, events, snapshots }
    } catch (error) {
        pc.close()
        throw error
    }
}

export async function describe(pc, signal) {
    await pc.setLocalDescription()
    signal?.throwIfAborted()
    if (pc.iceGatheringState !== 'complete') {
        await new Promise((resolve, reject) => {
            function finish() {
                pc.onicegatheringstatechange = null
                signal?.removeEventListener('abort', finish)
                if (signal?.aborted) reject(signal.reason)
                else resolve()
            }

            signal?.addEventListener('abort', finish)
            pc.onicegatheringstatechange = () => {
                if (pc.iceGatheringState === 'complete') finish()
            }
        })
    }
    return pc.localDescription.toJSON()
}

export function waitForOpen(channel) {
    if (channel.readyState === 'open') return
    return new Promise((resolve, reject) => {
        channel.onopen = resolve
        channel.onerror = () => reject(new Error('Ошибка канала данных WebRTC'))
        channel.onclose = () => reject(new Error('Канал данных WebRTC закрыт'))
    })
}

export class RtcLink {
    rttMs = null
    #left
    #right

    constructor(a, b, id, metrics, receive, openEndpoint) {
        this.#left = openEndpoint ? openEndpoint(a, b) : createEndpoint()
        try {
            this.#right = openEndpoint ? openEndpoint(b, a) : createEndpoint()
        } catch (error) {
            this.#left.pc.close()
            throw error
        }

        this.a = a
        this.b = b
        this.id = id
        this.metrics = metrics

        for (const [endpoint, from, to] of [[this.#left, b, a], [this.#right, a, b]]) {
            endpoint.snapshots.onmessage = event => receive(from, to, event.data)
            endpoint.events.onmessage = event => {
                const message = JSON.parse(event.data)
                const elapsed = performance.now() - message.time
                metrics.reliable++
                metrics.reliableMs = elapsed
                metrics.peakReliableMs = Math.max(metrics.peakReliableMs ?? 0, elapsed)

                if (message.type === 'ping') this.sendEvent(to, { type: 'pong', start: message.time })
                else if (message.type === 'pong') this.rttMs = performance.now() - message.start
                else receive(from, to, message)
            }
        }
    }

    async connect(signal) {
        let timer
        try {
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(
                    `Истекло время подключения ${this.a}–${this.b}`
                )), connectionTimeoutMs)
            })
            await Promise.race([this.#negotiate(signal), timeout])
            this.sendEvent(this.a, { type: 'ping' })
        } finally {
            clearTimeout(timer)
        }
    }

    async #negotiate(signal) {
        const left = this.#left.pc
        const right = this.#right.pc
        const offer = await describe(left)
        await right.setRemoteDescription(await signal(this.a, this.b, offer))
        const answer = await describe(right)
        await left.setRemoteDescription(await signal(this.b, this.a, answer))
        await Promise.all([
            waitForOpen(this.#left.events), waitForOpen(this.#right.events),
            waitForOpen(this.#left.snapshots), waitForOpen(this.#right.snapshots)
        ])
    }

    get channels() {
        return Number(this.#left.events.readyState === 'open' && this.#right.events.readyState === 'open')
            + Number(this.#left.snapshots.readyState === 'open' && this.#right.snapshots.readyState === 'open')
    }

    get open() {
        return this.channels === 2 && this.#left.pc.connectionState === 'connected'
            && this.#right.pc.connectionState === 'connected'
    }

    report() {
        const { a, b, id, open, channels, rttMs } = this
        const bufferedAmount = this.#left.snapshots.bufferedAmount + this.#right.snapshots.bufferedAmount
        return { a, b, id, open, channels, rttMs, bufferedAmount }
    }

    async receivedTransportBytes() {
        const bytes = await Promise.all([this.#left, this.#right].map(async ({ pc }) => {
            const stats = await pc.getStats()
            const transport = [...stats.values()].find(item => item.type === 'transport')
            if (!Number.isSafeInteger(transport?.bytesReceived) || transport.bytesReceived <= 0) {
                throw new Error(`Нет статистики приёма WebRTC для ${this.id}`)
            }
            return transport.bytesReceived
        }))
        return bytes[0] + bytes[1]
    }

    sendEvent(from, message) {
        const channel = (from === this.a ? this.#left : this.#right).events
        if (channel.readyState !== 'open') return false

        const data = JSON.stringify({ ...message, time: performance.now() })
        channel.send(data)
        this.metrics.bytes += data.length
        return true
    }

    sendSnapshot(from, packet) {
        const channel = (from === this.a ? this.#left : this.#right).snapshots
        if (channel.readyState !== 'open') return false
        if (channel.bufferedAmount >= queueLimit) {
            this.metrics.skipped++
            return false
        }

        channel.send(packet)
        this.metrics.bytes += packet.byteLength
        this.metrics.peakBufferedAmount = Math.max(this.metrics.peakBufferedAmount, channel.bufferedAmount)
        return true
    }

    bufferedAmount(from) {
        return (from === this.a ? this.#left : this.#right).snapshots.bufferedAmount
    }

    close() {
        for (const { pc, snapshots, events } of [this.#left, this.#right]) {
            snapshots.onmessage = events.onmessage = null
            pc.close()
        }
    }
}
