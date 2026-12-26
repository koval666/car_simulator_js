const firstAttemptMs = 5000
const maxAttemptMs = 30000

function pairId(a, b) {
    return Math.min(a, b) * 16 + Math.max(a, b)
}

export function reserveCount(size) {
    if (size < 2) return 0
    return size < 5 ? 1 : 2
}

export class RoomRoutes {
    #pairs = new Map()
    reserves = []

    update(host, slots) {
        const count = reserveCount(slots.length)
        const guests = slots.filter(peer => peer !== host)
        this.reserves = this.reserves.filter(peer => guests.includes(peer)).slice(0, count)
        for (const peer of guests) {
            if (this.reserves.length === count) break
            if (!this.reserves.includes(peer)) this.reserves.push(peer)
        }

        const needed = new Set()
        for (const a of this.reserves) {
            for (const b of guests) {
                if (b === a) continue
                const id = pairId(a, b)
                needed.add(id)
                if (!this.#pairs.has(id)) {
                    this.#pairs.set(id, { a, b, ready: new Set(), retryAt: 0, timeoutMs: firstAttemptMs })
                }
            }
        }
        for (const id of this.#pairs.keys()) {
            if (!needed.has(id)) this.#pairs.delete(id)
        }
    }

    connect(links) {
        const now = performance.now()
        for (const pair of this.#pairs.values()) {
            if (pair.ready.size === 2 || now < pair.retryAt) continue
            const a = links.get(pair.a)
            const b = links.get(pair.b)
            if (a?.offset === undefined || b?.offset === undefined) continue
            if (a.via === b.peer || b.via === a.peer) continue

            const ticket = crypto.randomUUID()
            const replace = pair.retryAt > 0
            pair.ready.clear()
            pair.ticket = ticket
            pair.retryAt = now + pair.timeoutMs
            pair.timeoutMs = Math.min(pair.timeoutMs * 2, maxAttemptMs)
            a.channel.sendRoom({ type: 'connect', peer: b.peer, key: b.key, ticket, replace })
            b.channel.sendRoom({ type: 'connect', peer: a.peer, key: a.key, ticket, replace })
        }
    }

    #pairForTicket(a, b, ticket) {
        if (!ticket || !Number.isInteger(a) || a < 0 || a > 15
            || !Number.isInteger(b) || b < 0 || b > 15) return
        const pair = this.#pairs.get(pairId(a, b))
        if (pair?.ticket === ticket) return pair
    }

    hasTicket(a, b, ticket) {
        return !!this.#pairForTicket(a, b, ticket)
    }

    report(sender, { peer, ticket, connected }) {
        const pair = this.#pairForTicket(sender, peer, ticket)
        if (!pair) return
        if (connected === true) pair.ready.add(sender)
        else {
            pair.ready.clear()
            pair.ticket = undefined
            pair.retryAt = performance.now() + 3000
            pair.timeoutMs = firstAttemptMs
        }
    }

    connected = (a, b) => this.#pairs.get(pairId(a, b))?.ready.size === 2

    successor(slots, host, links) {
        for (const peer of this.reserves) {
            const link = links.get(peer)
            if (!link?.synced || link.offset === undefined || link.via !== undefined) continue
            if (slots.every(other => other === host || other === peer || this.connected(peer, other))) return link
        }
    }
}
