import { closestDistanceSquared, nextBand, periods } from './distributionRates.js'

function distanceSquared(a, b) {
    return closestDistanceSquared(a.x - b.x, a.z - b.z, a.vx - b.vx, a.vz - b.vz)
}

function newRoute() {
    return { next: 0, band: 0, last: undefined }
}

export class RoomFeed {
    #states = new Map()
    #stopped = new Map()
    #routes
    #tick = 0

    constructor(limit) {
        this.#routes = Array.from({ length: limit }, () => Array.from({ length: limit }, newRoute))
    }

    forget(slot) {
        this.#states.delete(slot)
        this.#stopped.delete(slot)
        for (const routes of this.#routes) routes[slot] = newRoute()
        this.#routes[slot].forEach((_, peer, routes) => routes[peer] = newRoute())
    }

    stop(slot, generation) {
        this.#stopped.set(slot, Math.max(generation, this.#stopped.get(slot) ?? 0))
        if (this.#states.get(slot)?.generation <= generation) this.#states.delete(slot)
    }

    accept(snapshot) {
        const { slot, generation, sequence, step } = snapshot
        if (generation <= (this.#stopped.get(slot) ?? 0)) return false
        const previous = this.#states.get(slot)
        if (previous && (generation < previous.generation || generation === previous.generation
            && (sequence <= previous.sequence || step <= previous.step))) return false
        this.#states.set(slot, snapshot)
        return true
    }

    publish(host, channels, reserves, connected) {
        this.#tick++
        for (const [peer, channel] of channels) {
            const reserve = reserves.includes(peer)
            const recipient = this.#states.get(peer)
            const routes = this.#routes[peer]
            channel.sendSnapshot(host)
            const due = []
            for (const [owner, state] of this.#states) {
                if (owner === peer || state.epoch !== host.epoch || host.time - state.time > 250) continue
                if (reserve && connected(peer, owner)) continue

                const route = routes[owner]
                if (route.last === state) continue
                const first = state.generation !== route.last?.generation
                if (first || this.#tick % 6 === 0) {
                    const distance = !reserve && recipient && host.time - recipient.time <= 250
                        ? distanceSquared(state, recipient) : 0
                    const band = nextBand(route.band, distance)
                    if (first || route.band !== band) route.next = this.#tick
                    route.band = band
                }

                if (this.#tick < route.next) continue
                const period = periods[route.band]
                route.next = this.#tick + period
                route.last = state
                due.push(period === 1 ? state : { ...state, hz: 60 / period })
            }
            if (due.length > 1) due.sort((a, b) => b.hz - a.hz)
            channel.sendSnapshots(due)
        }
    }
}
