import { RtcLink } from './rtcLink.js'

export type GrLinkOptions = {
    delayMs: number
    jitterMs: number
    lossPercent: number
    seed: number
    phaseMs: number
    repeatDecisions?: boolean
    measureTraffic?: boolean
    cut?: { owner: number, fromMs: number, toMs: number, direction: 'up' | 'down' | 'both' }
}

export type GrLinkEvents<P, D> = {
    hostPose(owner: number, pose: P): void
    remotePose(to: number, owner: number, pose: P): void
    claim(owner: number, claim: D): void
    decision(owner: number, decision: D): void
}

type EventType = 'claim' | 'decision' | 'interval' | 'ghost'
type ByType = Record<'snapshot' | EventType, number>

function counters(): ByType {
    return { snapshot: 0, claim: 0, decision: 0, interval: 0, ghost: 0 }
}

type Payload = {
    packets: ByType
    bytes: ByType
    retries: number
    snapshots: number
    events: number
    commands: number
    upstream: number
    downstream: number
}

function payload(): Payload {
    return {
        packets: counters(), bytes: counters(), retries: 0,
        snapshots: 0, events: 0, commands: 0, upstream: 0, downstream: 0,
    }
}

export type GrLinkStats = {
    traffic?: Payload & { peers: Payload[] }
    sent: number
    received: number
    eventsSent: number
    eventsReceived: number
    dropped: number
    retries: number
}

export type GrLink<P, D> = {
    stats: GrLinkStats
    sendPose(owner: number, pose: P): void
    sendClaim(owner: number, claim: D): void
    sendDecision(owner: number, decision: D, repeatAfterMs?: number): void
    advance(ms: number): void
    close(): void
}

const host = -1

type Packet<P, D> = { owner: number, pose: P } | { event: D }
type Delivery = { at: number, run(): void }

function createChannel(seed: number, route: string) {
    let state = seed
    for (const char of route) state = Math.imul(state ^ char.charCodeAt(0), 16777619)
    return {
        pending: [] as { ready: boolean, send(): void }[],
        random() {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0
            return state / 2 ** 32
        },
    }
}

function createLink<P, D extends { type: EventType }>(owners: number,
    options: GrLinkOptions,
    events: GrLinkEvents<P, D>,
    peers?: RtcLink[]) {
    const stats: GrLinkStats = { sent: 0, received: 0, eventsSent: 0, eventsReceived: 0, dropped: 0, retries: 0 }
    if (options.measureTraffic) stats.traffic = { ...payload(), peers: Array.from({ length: owners }, payload) }
    const channels = new Map<string, ReturnType<typeof createChannel>>()
    const queue: Delivery[] = []
    const encoder = new TextEncoder()
    const { delayMs, jitterMs, lossPercent, seed, cut } = options
    let now = 0
    let closed = false

    function schedule(at: number, run: () => void) {
        let index = queue.length
        while (index > 0 && queue[index - 1].at > at) index--
        queue.splice(index, 0, { at, run })
    }

    function receive(from: number, to: number, packet: Packet<P, D>) {
        stats.received++
        if ('event' in packet) {
            stats.eventsReceived++
            if (to === host) events.claim(from, packet.event)
            else {
                events.decision(to, packet.event)
                if (options.repeatDecisions) events.decision(to, packet.event)
            }
        } else if (to === host) {
            events.hostPose(from, packet.pose)
            for (let i = 0; i < owners; i++) {
                if (i !== from) send(host, i, packet)
            }
        } else {
            events.remotePose(to, packet.owner, packet.pose)
        }
    }

    function transmit(from: number, to: number, packet: Packet<P, D>) {
        const owner = from === host ? to : from
        const traffic = stats.traffic
        let bytes = 0
        if (peers) {
            const peer = peers[owner]
            if ('event' in packet) {
                const before = peer.metrics.bytes
                if (!peer.sendEvent(from, packet)) throw new Error('Канал решений WebRTC закрыт')
                bytes = peer.metrics.bytes - before
            } else {
                const snapshot = encoder.encode(JSON.stringify(packet))
                if (!peer.sendSnapshot(from, snapshot)) {
                    stats.dropped++
                    return
                }
                bytes = snapshot.byteLength
            }
        } else if (traffic) {
            bytes = encoder.encode(JSON.stringify(packet)).byteLength
        }

        if (traffic) {
            const type = 'event' in packet ? packet.event.type : 'snapshot'
            for (const counter of [traffic, traffic.peers[owner]]) {
                counter.packets[type]++
                counter.bytes[type] += bytes
                if ('event' in packet) counter.events += bytes
                else counter.snapshots += bytes
                if (from === host) counter.downstream += bytes
                else counter.upstream += bytes
            }
        }
        stats.sent++
        if ('event' in packet) stats.eventsSent++
        if (!peers) receive(from, to, packet)
    }

    function send(from: number,
        to: number,
        packet: Packet<P, D>,
        repeatAfterMs?: number) {

        if (closed) return
        const reliable = 'event' in packet
        const route = `${from}:${to}:${reliable ? 'events' : packet.owner}`
        if (!channels.has(route)) channels.set(route, createChannel(seed, route))
        const channel = channels.get(route)!
        const pending = { ready: false, send: () => transmit(from, to, packet) }
        if (reliable) channel.pending.push(pending)

        function attempt(copy = false) {
            if (pending.ready && !copy) return
            const direction = from === host ? 'down' : 'up'
            const owner = from === host ? to : from
            const blocked = cut && cut.owner === owner && now >= cut.fromMs && now < cut.toMs
                && (cut.direction === direction || cut.direction === 'both')
            const path = copy ? channels.get(route + ':copy')! : channel
            const lost = path.random() * 100 < lossPercent
            const delay = Math.max(0, delayMs + jitterMs * (2 * path.random() - 1))
            if (blocked || lost) {
                if (!reliable || copy) {
                    stats.dropped++
                    return
                }
                schedule(blocked ? cut.toMs : now + Math.max(2, 2 * delayMs), () => {
                    if (pending.ready) return
                    stats.retries++
                    if (stats.traffic) {
                        stats.traffic.retries++
                        stats.traffic.peers[owner].retries++
                    }
                    attempt()
                })
                return
            }

            schedule(now + delay, () => {
                if (!reliable || pending.ready && !channel.pending.includes(pending)) return pending.send()
                if (pending.ready) {
                    channel.pending.splice(channel.pending.indexOf(pending) + 1, 0, { ...pending })
                    return
                }
                pending.ready = true
                while (channel.pending[0]?.ready) channel.pending.shift()!.send()
            })
        }

        attempt()
        if (repeatAfterMs !== undefined && !peers) {
            const key = route + ':copy'
            if (!channels.has(key)) channels.set(key, createChannel(seed, key))
            schedule(now + repeatAfterMs, () => attempt(true))
        }
    }

    const link: GrLink<P, D> = {
        stats,
        sendPose: (owner, pose) => send(owner, host, { owner, pose: structuredClone(pose) }),
        sendClaim: (owner, claim) => send(owner, host, { event: structuredClone(claim) }),
        sendDecision: (owner, decision, repeatAfterMs) =>
            send(host, owner, { event: structuredClone(decision) }, repeatAfterMs),
        advance(ms) {
            if (ms < now) throw new RangeError('Время модели не может идти назад')
            while (queue[0]?.at <= ms) {
                const delivery = queue.shift()!
                now = delivery.at
                delivery.run()
            }
            now = ms
        },
        close() {
            closed = true
            queue.length = 0
            channels.clear()
            peers?.forEach(peer => peer.close())
        },
    }

    function enqueue(from: number, to: number, packet: Packet<P, D>) {
        if (!closed) schedule(now, () => receive(from, to, packet))
    }

    return { link, enqueue }
}

export function createVirtualLink<P, D extends { type: EventType }>(owners: number,
    options: GrLinkOptions,
    events: GrLinkEvents<P, D>): GrLink<P, D> {
    return createLink(owners, options, events).link
}

export async function openRtcLink<P, D extends { type: EventType }>(owners: number,
    options: GrLinkOptions,
    events: GrLinkEvents<P, D>,
    signal?: AbortSignal): Promise<GrLink<P, D>> {
    signal?.throwIfAborted()
    const peers: RtcLink[] = []
    const { link, enqueue } = createLink(owners, options, events, peers)
    const decoder = new TextDecoder()
    const metrics = { bytes: 0, reliable: 0, skipped: 0, peakBufferedAmount: 0 }

    function receive(from: number, to: number, data: ArrayBuffer | { event: D }) {
        enqueue(from, to, data instanceof ArrayBuffer ? JSON.parse(decoder.decode(data)) : data)
    }

    const localSignal = (_from: number, _to: number, sdp: RTCSessionDescriptionInit) => sdp
    let cancel: () => void
    const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(signal?.reason)
        signal?.addEventListener('abort', cancel)
    })
    try {
        for (let owner = 0; owner < owners; owner++) {
            peers.push(new RtcLink(owner, host, owner, metrics, receive))
        }
        await Promise.race([Promise.all(peers.map(peer => peer.connect(localSignal))), cancelled])
        signal?.throwIfAborted()
        return link
    } catch (error) {
        link.close()
        signal?.throwIfAborted()
        throw error
    } finally {
        signal?.removeEventListener('abort', cancel!)
    }
}
