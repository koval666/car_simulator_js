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
                if (!this.#pairs.has(id)) this.#pairs.set(id, { a, b, ready: new Set(), retry: 0 })
            }
        }
        for (const id of this.#pairs.keys()) {
            if (!needed.has(id)) this.#pairs.delete(id)
        }
    }

    connect(links) {
        const now = performance.now()
        for (const pair of this.#pairs.values()) {
            if (now < pair.retry) continue
            const a = links.get(pair.a)
            const b = links.get(pair.b)
            if (!a || !b) continue
            const ticket = crypto.randomUUID()
            const replace = !!pair.ticket
            pair.ticket = ticket
            pair.retry = Infinity
            a.channel.sendRoom({ type: 'connect', peer: b.peer, key: b.key, ticket, replace })
            b.channel.sendRoom({ type: 'connect', peer: a.peer, key: a.key, ticket, replace })
        }
    }

    report(sender, { peer, ticket, connected }) {
        if (!Number.isInteger(peer) || peer < 0 || peer > 15) return
        const pair = this.#pairs.get(pairId(sender, peer))
        if (!pair || !ticket || pair.ticket !== ticket) return
        if (connected === true) pair.ready.add(sender)
        else {
            pair.ready.clear()
            pair.retry = performance.now() + 3000
        }
    }

    connected = (a, b) => this.#pairs.get(pairId(a, b))?.ready.size === 2

    successor(slots, host, links) {
        for (const peer of this.reserves) {
            const link = links.get(peer)
            if (!link?.synced || link.offset === undefined) continue
            if (slots.every(other => other === host || other === peer || this.connected(peer, other))) return link
        }
    }
}
