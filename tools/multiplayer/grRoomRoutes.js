import { compareQuality, hostQuality, routeQuality, validQuality } from './grRoomQuality.js'

const firstAttemptMs = 5000
const maxAttemptMs = 30000

function pairId(a, b) {
    return Math.min(a, b) * 16 + Math.max(a, b)
}

export function reserveCount(size) {
    if (size < 2) return 0
    return size === 2 ? 1 : 2
}

export class RoomRoutes {
    #pairs = new Map()
    #leading = new Map()
    #nextTransfer = 0
    #previousHostKey
    #pending
    #retryAt = 0
    #deadline
    #probeReady
    #tried = new Set()
    #guests = []
    reserves = []
    probe

    constructor(afterTransfer = false, previousHostKey) {
        this.#previousHostKey = previousHostKey
        if (afterTransfer) this.#nextTransfer = performance.now() + 60000
    }

    update(host, slots, links) {
        const count = reserveCount(slots.length)
        const guests = slots.filter(peer => peer !== host)
        if (guests.length !== this.#guests.length || guests.some((peer, i) => this.#guests[i] !== peer)) {
            this.#finishProbe(performance.now())
            this.#leading.clear()
            this.#guests = guests
            this.#tried.clear()
        }

        this.reserves = this.reserves.filter(peer => guests.includes(peer))
        if (this.reserves.length > count) {
            const relays = new Set(guests.map(peer => links.get(peer).via))
            this.reserves.sort((a, b) => Number(relays.has(b)) - Number(relays.has(a)))
            this.reserves.length = count
        }
        for (const peer of guests) {
            if (this.reserves.length === count) break
            if (!this.reserves.includes(peer)) this.reserves.push(peer)
        }

        if (this.reserves.includes(this.probe)) this.#finishProbe(performance.now())
        const needed = new Set()
        const targets = this.probe === undefined ? this.reserves : [...this.reserves, this.probe]
        for (const a of targets) {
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
            pair.quality = undefined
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

    pending(sender, { peer, ticket }) {
        const pair = this.#pairForTicket(sender, peer, ticket)
        if (pair && pair.pending !== ticket) {
            pair.pending = ticket
            pair.retryAt = performance.now() + maxAttemptMs
        }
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

    reportQuality(sender, samples) {
        if (!this.reserves.includes(sender) && sender !== this.probe) return
        if (!Array.isArray(samples) || samples.length > 14) return
        const now = performance.now()
        for (const sample of samples) {
            if (!Array.isArray(sample) || sample.length !== 3) continue
            const [peer, ticket, data] = sample
            const pair = this.#pairForTicket(sender, peer, ticket)
            if (pair?.ready.size !== 2 || !validQuality(data)) continue
            pair.quality = data
            pair.measuredAt = now
        }
    }

    #incumbent(guests, links, now, sample) {
        const direct = guests.map(peer => links.get(peer).quality.read(now))
        if (direct.every(Boolean)) return hostQuality(direct, 0, sample, { incumbent: true })
    }

    #quality(peer, guests, links, now, host) {
        const direct = links.get(peer)
        if (!direct?.synced || direct.via !== undefined || direct.offset === undefined) return
        const toHost = direct.quality.read(now)
        if (!toHost) return

        let missing = 0
        const routes = [toHost]
        for (const other of guests) {
            if (peer === other) continue
            const pair = this.#pairs.get(pairId(peer, other))
            if (!pair && !this.reserves.includes(peer) && peer !== this.probe) continue
            if (pair?.ready.size !== 2) {
                missing++
                continue
            }
            const data = routeQuality(pair, now)
            if (!data) return
            routes.push(data)
        }
        const sample = now - direct.reportedAt < 3000 ? direct.performance : undefined
        return hostQuality(routes, missing, sample, { host })
    }

    #finishProbe(now) {
        this.#pending = undefined
        if (this.probe === undefined) return false
        if (this.reserves.includes(this.probe)) this.#tried.clear()
        else this.#tried.add(this.probe)
        this.probe = undefined
        this.#retryAt = now + 20000
        return true
    }

    #ready(peer, guests, links) {
        const link = links.get(peer)
        return link?.synced && link.offset !== undefined && link.via === undefined
            && guests.every(other => other === peer || this.connected(peer, other))
    }

    preferredHost(room, slots, links, sample, version) {
        const now = performance.now()
        const guests = slots.filter(peer => peer !== room.host)
        const host = this.#incumbent(guests, links, now, sample)
        const previous = this.#leading
        this.#leading = new Map()
        if (!host?.measured || now < this.#nextTransfer) return

        let best
        for (const peer of this.reserves) {
            if (slots.length > 2 && !room.coordinators.includes(peer)) continue
            const link = links.get(peer)
            if (link.version !== version || link.revision !== room.revision || !this.#ready(peer, guests, links)) continue
            const quality = this.#quality(peer, guests, links, now, host)
            const advantage = this.#previousHostKey && link.key === this.#previousHostKey ? 50 : 30
            if (!quality?.suitable || host.cost - quality.cost < advantage) continue

            const streak = previous.get(peer)
            const rounds = streak && now - streak.last <= 2000 ? streak.rounds + 1 : 1
            this.#leading.set(peer, { rounds, last: now })
            if (rounds < 10) continue
            if (!best || quality.cost < best.cost) best = { peer, cost: quality.cost }
        }
        if (!best) return

        this.#leading.clear()
        return links.get(best.peer)
    }

    review(host, slots, links, sample) {
        const now = performance.now()
        if (now < this.#retryAt) return false
        const guests = slots.filter(peer => peer !== host)
        if (guests.length <= this.reserves.length
            || guests.some(peer => links.get(peer).recovering || links.get(peer).via !== undefined)
            || this.probe !== undefined && now >= this.#deadline) return this.#finishProbe(now)

        if (this.probe !== undefined && !this.#probeReady && this.#ready(this.probe, guests, links)) {
            this.#probeReady = true
            this.#deadline = Math.max(this.#deadline, now + 11000)
        }

        const incumbent = this.#incumbent(guests, links, now, sample)
        let weakest
        for (const peer of this.reserves) {
            const quality = this.#quality(peer, guests, links, now, incumbent)
            if (!quality) {
                this.#pending = undefined
                return false
            }
            if (!weakest || compareQuality(quality, weakest.quality) > 0) weakest = { peer, quality }
        }

        let best
        for (const peer of guests) {
            if (this.reserves.includes(peer) || this.probe !== undefined && this.probe !== peer) continue
            const quality = this.#quality(peer, guests, links, now, incumbent)
            if (!quality || quality.missing || compareQuality(quality, weakest.quality) >= 0) continue
            const tried = this.#tried.has(peer)
            if (!best || !tried && best.tried || tried === best.tried && compareQuality(quality, best.quality) < 0) {
                best = { peer, quality, tried }
            }
        }
        if (!best) {
            this.#pending = undefined
            return false
        }

        if (this.#pending?.peer !== best.peer || this.#pending.replace !== weakest.peer) {
            this.#pending = { peer: best.peer, replace: weakest.peer, rounds: 1 }
            return false
        }
        const requiredRounds = this.probe === undefined ? 7 : 3
        if (++this.#pending.rounds < requiredRounds) return false

        if (this.probe === undefined) {
            if (best.tried) this.#tried.clear()
            this.probe = best.peer
            this.#probeReady = false
            this.#deadline = now + 15000
            this.#pending = undefined
            return true
        }
        this.reserves = this.reserves.map(peer => peer === weakest.peer ? best.peer : peer)
        return this.#finishProbe(now)
    }

    successor(slots, host, links) {
        const guests = slots.filter(peer => peer !== host)
        const now = performance.now()
        let best, bestQuality
        for (const peer of this.reserves) {
            if (!this.#ready(peer, guests, links)) continue
            const quality = this.#quality(peer, guests, links, now)
            if (!best || quality && (!bestQuality || compareQuality(quality, bestQuality) < 0)) {
                best = links.get(peer)
                bestQuality = quality
            }
        }
        return best
    }
}
