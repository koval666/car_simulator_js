import { compareQuality, hostQuality, routeQuality, validQuality } from './grRoomQuality.js'
import { compareTurn, estimateTurnTraffic } from './grRoomTurn.js'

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
    #turn
    #leading = new Map()
    #nextTransfer = 0
    #previousHostKey
    #exitDecision
    #pending
    #retryAt = 0
    #deadline
    #probeReady
    #probeBeatsBoth
    #tried = new Set()
    #guests = []
    #coordinators = []
    #revision
    reserves = []
    probe

    constructor(afterTransfer = false, previousHostKey, turn) {
        this.#turn = turn
        this.#previousHostKey = previousHostKey
        if (afterTransfer) this.#nextTransfer = performance.now() + 60000
    }

    update({ host, coordinators, revision }, slots, links) {
        this.#coordinators = coordinators
        const count = reserveCount(slots.length)
        const guests = slots.filter(peer => peer !== host)
        const choice = this.#revision === revision ? this.#initialReserve(host, guests, links) : undefined
        if (this.#revision !== revision) {
            this.#revision = revision
            this.#probeBeatsBoth = false
            if (this.#pending) this.#pending.beatsBoth = false
            for (const pair of this.#pairs.values()) {
                pair.quality = undefined
                pair.relays = undefined
            }
            if (coordinators.length === 3) this.reserves = coordinators.slice(1)
        }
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
        if (choice && this.reserves.length < count) this.reserves.push(choice.peer)
        if (choice && this.reserves.includes(choice.peer)) this.#turn.ice.roles?.decision(choice.decision)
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

    #coverageTarget(links, now) {
        let best
        for (const peer of this.reserves) {
            const link = links.get(peer)
            if (!link?.synced || link.offset === undefined || link.via !== undefined || link.departing) continue
            const missing = this.#guests.filter(other => other !== peer && !this.connected(peer, other))
            const needsMandate = this.#coordinators.length === 2 && !this.#coordinators.includes(peer)
            const unavailable = missing.some(other => this.#pairs.get(pairId(peer, other))?.failedUntil > now)
            if (best && (unavailable !== best.unavailable ? unavailable
                : needsMandate !== best.needsMandate ? !needsMandate : missing.length >= best.missing)) continue
            best = { peer, unavailable, needsMandate, missing: missing.length }
        }
        return best?.peer
    }

    connect(links) {
        const now = performance.now()
        const target = this.#coverageTarget(links, now)
        for (const pair of this.#pairs.values()) {
            if (pair.ready.size === 2 || now < pair.retryAt) continue
            const a = links.get(pair.a)
            const b = links.get(pair.b)
            if (a?.offset === undefined || b?.offset === undefined) continue
            if (a.via === b.peer || b.via === a.peer) continue

            const ticket = crypto.randomUUID()
            const replace = pair.retryAt > 0
            const quorum = this.reserves.includes(pair.a) && this.reserves.includes(pair.b)
            const coverage = pair.a === target || pair.b === target
            const allowTurn = quorum || replace && coverage
            pair.ready.clear()
            pair.quality = undefined
            pair.relays = undefined
            pair.ticket = ticket
            pair.allowTurn = allowTurn
            pair.retryAt = now + pair.timeoutMs
            pair.timeoutMs = Math.min(pair.timeoutMs * 2, maxAttemptMs)
            const message = { type: 'connect', ticket, replace, allowTurn }
            a.channel.sendRoom({ ...message, peer: b.peer, key: b.key })
            b.channel.sendRoom({ ...message, peer: a.peer, key: a.key })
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
        if (connected === true) {
            pair.ready.add(sender)
            if (pair.ready.size === 2) {
                pair.timeoutMs = firstAttemptMs
                pair.failedUntil = undefined
            }
        } else {
            const now = performance.now()
            if (pair.allowTurn && pair.ready.size !== 2) pair.failedUntil = now + maxAttemptMs
            pair.ready.clear()
            pair.ticket = undefined
            pair.retryAt = now + (pair.allowTurn || pair.timeoutMs <= 2 * firstAttemptMs ? 3000 : pair.timeoutMs)
        }
    }

    connected = (a, b) => this.#pairs.get(pairId(a, b))?.ready.size === 2

    reportQuality(sender, samples, relays) {
        if (!this.reserves.includes(sender) && sender !== this.probe) return
        for (const pair of this.#pairs.values()) {
            if (pair.measuredBy === sender) pair.quality = undefined
            pair.relays?.delete(sender)
        }
        if (!Array.isArray(samples) || samples.length > 14) return
        const now = performance.now()
        for (const [index, sample] of samples.entries()) {
            if (!Array.isArray(sample) || sample.length !== 3) continue
            const [peer, ticket, data] = sample
            const pair = this.#pairForTicket(sender, peer, ticket)
            if (pair?.ready.size !== 2 || !validQuality(data)) continue
            pair.quality = data
            pair.measuredBy = sender
            pair.measuredAt = now
            if (this.#turn) {
                const count = Array.isArray(relays) && relays.length === samples.length ? relays[index] : undefined
                pair.relays ??= new Map()
                pair.relays.set(sender, { count, at: now })
            }
        }
    }

    #incumbent(guests, links, now, sample) {
        const direct = guests.map(peer => links.get(peer).quality.read(now))
        if (direct.every(Boolean)) return hostQuality(direct, 0, sample, { incumbent: true })
    }

    #relayQuality(via, peer, links, now) {
        const first = links.get(via)?.quality.read(now)
        const pair = this.#pairs.get(pairId(via, peer))
        const second = pair?.ready.size === 2 && pair.measuredBy === via && routeQuality(pair, now)
        if (first && second) return first.map((value, i) => value + second[i])
    }

    relayFor(guest, links, ice, now, measuredRtt) {
        if (this.probe !== undefined || this.reserves.includes(guest.peer) || !guest.synced
            || guest.via !== undefined || guest.departing || now - guest.reportedAt >= 3000
            || !guest.directReserves?.length || ice.path(guest.peer) !== 'turn') return
        const current = guest.quality.read(now)
        if (!current) return
        const rttLimit = Math.min(180, current[2] + 20)
        if (measuredRtt !== undefined && measuredRtt > rttLimit) return

        let best
        for (const via of this.reserves) {
            if (guest.snapshotRoute && guest.snapshotRoute.via !== via) continue
            if (!this.#coordinators.includes(via) || !guest.directReserves.includes(via)
                || !this.#ready(via, this.#guests, links) || ice.path(via) !== 'direct'
                || this.#guests.some(peer => links.get(peer)?.via === via
                    || peer !== guest.peer && links.get(peer)?.snapshotRoute?.via === via)) continue
            const relay = links.get(via)
            const load = relay.performance
            if (relay.departing || relay.revision !== guest.revision
                || now - relay.reportedAt >= 3000 || !load || load.stops
                || !Number.isFinite(load.relayMissed) || load.relayMissed < 0 || load.relayMissed > .02
                || load.load > .65 || load.queue > .2 || load.missed > .02 || load.lagMs > 20) continue
            const path = this.#relayQuality(via, guest.peer, links, now)
            if (!path || path[0] > 40 || path[1] || path[2] > rttLimit) continue
            if (!best || path[2] < best.rtt) best = { via, rtt: path[2] }
        }
        return best?.via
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

    #relayCount(a, b, host, now) {
        if (a === host || b === host) return this.#turn.ice.relayCount(a === host ? b : a)
        const pair = this.#pairs.get(pairId(a, b))
        if (pair?.ready.size !== 2 || !pair.relays) return
        let count
        for (const report of pair.relays.values()) {
            if (now - report.at >= 3000) continue
            if (![0, 1, 2].includes(report.count) || count !== undefined && report.count !== count) return
            count = report.count
        }
        return count
    }

    #traffic(peer, { host, slots, links, now }) {
        return estimateTurnTraffic(peer, slots, {
            limit: this.#turn.limit, bots: this.#turn.bots ?? 0,
            relayCount: (a, b) => this.#relayCount(a, b, host, now),
            via: peer === host ? guest => {
                const link = links.get(guest)
                return link?.snapshotRoute?.phase === 'active' ? link.snapshotRoute.via : link?.via
            } : undefined,
        })
    }

    #turnCandidate({ peer, quality }, context) {
        const { host, slots, links, now } = context
        if (!quality?.measured || quality.missing || links.get(peer).departing) return
        const traffic = this.#traffic(peer, context)
        if (!traffic) return
        const samples = new Map()
        for (const guest of slots) {
            if (guest === peer) continue
            const sample = guest === host ? links.get(peer).quality.read(now)
                : routeQuality(this.#pairs.get(pairId(peer, guest)), now)
            if (!sample) return
            samples.set(guest, sample)
        }
        return { peer, quality, traffic, samples }
    }

    #turnChoice(role, best, candidates, context) {
        if (!this.#turn || candidates.length < 2) return
        const { host, slots } = context
        const known = role === 'leave' || this.#traffic(host, context)
        const baseline = known && this.#turnCandidate(best, context)
        let result
        for (const other of candidates) {
            if (other.peer === best.peer) continue
            const candidate = baseline && this.#turnCandidate(other, context)
            const decision = compareTurn(role, slots.length, baseline, candidate)
            const accepted = decision.reason === 'accepted'
            if (result) {
                const previous = result.decision
                if (accepted !== (previous.reason === 'accepted')) {
                    if (!accepted) continue
                } else if ((decision.candidateBytes ?? Infinity) > (previous.candidateBytes ?? Infinity)
                    || decision.candidateBytes === previous.candidateBytes
                    && decision.candidateRelayBytes >= previous.candidateRelayBytes) continue
            }
            result = { peer: accepted ? other.peer : best.peer, decision }
        }
        return result
    }

    #initialReserve(host, guests, links) {
        if (!this.#turn || this.reserves.filter(peer => guests.includes(peer)).length >= reserveCount(guests.length + 1)) return
        const available = guests.filter(peer => !this.reserves.includes(peer))
        if (available.length < 2 || guests.some(peer => !links.has(peer)) || !this.#ready(available[0], guests, links)) return
        const now = performance.now()
        const incumbent = this.#incumbent(guests, links, now)
        const candidates = available.filter(peer => this.#ready(peer, guests, links))
            .map(peer => ({ peer, quality: this.#quality(peer, guests, links, now, incumbent) }))
        return this.#turnChoice('reserve', candidates[0], candidates, { host, slots: [host, ...guests], links, now })
    }

    #selectHost(role, best, candidates, context) {
        const choice = this.#turnChoice(role, best, candidates, context)
        if (role === 'leave') this.#exitDecision = choice?.decision
        else if (choice) this.#turn.ice.roles?.decision(choice.decision)
        return context.links.get(choice?.peer ?? best.peer)
    }

    recordExitChoice() {
        if (this.#exitDecision) this.#turn.ice.roles?.decision(this.#exitDecision)
        this.#exitDecision = undefined
    }

    preferredHost(room, slots, links, sample, version) {
        const now = performance.now()
        const guests = slots.filter(peer => peer !== room.host)
        const host = this.#incumbent(guests, links, now, sample)
        const previous = this.#leading
        this.#leading = new Map()
        if (!host?.measured || now < this.#nextTransfer) return

        let best
        const eligible = []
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
            const candidate = { peer, quality }
            eligible.push(candidate)
            if (!best || quality.cost < best.quality.cost) best = candidate
        }
        if (!best) return

        this.#leading.clear()
        return this.#selectHost('rotation', best, eligible, { host: room.host, slots, links, now })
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
        const reserves = []
        let weakest
        for (const peer of this.reserves) {
            const quality = this.#quality(peer, guests, links, now, incumbent)
            if (!quality) {
                this.#pending = undefined
                return false
            }
            const reserve = { peer, quality }
            reserves.push(reserve)
            if (!weakest || compareQuality(quality, weakest.quality) > 0) weakest = reserve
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

        const retained = reserves.find(reserve => reserve !== weakest)
        const beatsBoth = !!this.#turn && !!retained && compareQuality(best.quality, retained.quality) < 0
        if (this.#pending?.peer !== best.peer || this.#pending.replace !== weakest.peer) {
            this.#pending = { peer: best.peer, replace: weakest.peer, rounds: 1, beatsBoth }
            return false
        }
        this.#pending.beatsBoth &&= beatsBoth
        const requiredRounds = this.probe === undefined ? 7 : 3
        if (++this.#pending.rounds < requiredRounds) return false

        if (this.probe === undefined) {
            if (best.tried) this.#tried.clear()
            this.probe = best.peer
            this.#probeBeatsBoth = this.#pending.beatsBoth
            this.#probeReady = false
            this.#deadline = now + 15000
            this.#pending = undefined
            return true
        }
        let replace = weakest.peer
        if (this.#probeBeatsBoth && this.#pending.beatsBoth && best.quality.suitable
            && this.#ready(best.peer, guests, links) && reserves.every(({ peer }) => this.#ready(peer, guests, links))) {
            const choice = this.#turnChoice('reserve', retained, reserves, { host, slots, links, now })
            this.#turn.ice.roles?.decision(choice.decision)
            if (choice.peer === weakest.peer) replace = retained.peer
        }
        this.reserves = this.reserves.map(peer => peer === replace ? best.peer : peer)
        return this.#finishProbe(now)
    }

    successor(slots, host, links) {
        this.#exitDecision = undefined
        const guests = slots.filter(peer => peer !== host)
        const now = performance.now()
        let best, bestQuality
        const eligible = []
        for (const peer of this.reserves) {
            if (!this.#ready(peer, guests, links)) continue
            const quality = this.#quality(peer, guests, links, now)
            eligible.push({ peer, quality })
            if (!best || quality && (!bestQuality || compareQuality(quality, bestQuality) < 0)) {
                best = links.get(peer)
                bestQuality = quality
            }
        }
        if (!best || !this.#turn || eligible.length < 2) return best
        return this.#selectHost('leave', { peer: best.peer, quality: bestQuality }, eligible,
            { host, slots: guests, links, now })
    }
}
