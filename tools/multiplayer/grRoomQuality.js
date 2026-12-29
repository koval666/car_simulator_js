const sampleCount = 5
const maxAgeMs = 3000
const probeTag = 255

export class LinkQuality {
    #samples = []
    #sequence = 0
    #sentAt
    #sent = false
    #received = false
    #lastEcho = -Infinity

    receive(channel, packet) {
        if (packet[0] !== probeTag || packet.length !== 3) return false
        const now = performance.now()
        if (packet[1] === 0 && now - this.#lastEcho >= 500) {
            this.#lastEcho = now
            channel.sendTransit(new Uint8Array([probeTag, 1, packet[2]]))
        } else if (packet[1] === 1 && packet[2] === this.#sequence) {
            this.#received = true
        }
        return true
    }

    sample(channel, rtt) {
        const now = performance.now()
        let lost
        if (this.#sentAt !== undefined && now - this.#sentAt < maxAgeMs) {
            if (this.#sent) lost = !this.#received
            this.#samples.push({ rtt: Math.round(rtt), sent: this.#sent, lost: !this.#received })
            if (this.#samples.length > sampleCount) this.#samples.shift()
        } else {
            this.#samples.length = 0
        }

        this.#sequence = (this.#sequence + 1) & 255
        this.#received = false
        this.#sentAt = now
        this.#sent = channel.sendTransit(new Uint8Array([probeTag, 0, this.#sequence]))
        return lost
    }

    hasFreshSamples(now) {
        return this.#samples.length === sampleCount && now - this.#sentAt < maxAgeMs
    }

    countProbes(now, totals) {
        if (!this.hasFreshSamples(now)) return
        for (const sample of this.#samples) {
            if (!sample.sent) continue
            totals.sent++
            if (sample.lost) totals.lost++
        }
    }

    read(now) {
        if (!this.hasFreshSamples(now)) return
        const times = this.#samples.map(sample => sample.rtt).sort((a, b) => a - b)
        const losses = this.#samples.filter(sample => sample.lost).length
        return [times[3] - times[1], losses, times[2]]
    }
}

export function validQuality(data) {
    return Array.isArray(data) && data.length === 3 && data[1] <= sampleCount
        && data.every(value => Number.isInteger(value) && value >= 0 && value <= 15000)
}

export function routeQuality(pair, now) {
    if (pair.quality && now - pair.measuredAt < maxAgeMs) return pair.quality
}

export class RoomPerformance {
    #worker
    #measuredAt
    #stoppedByLag = false
    #stops = []

    clearCurrent() {
        this.#worker = undefined
        this.#stoppedByLag = false
    }

    report({ load, lagMs, stops }) {
        this.#measuredAt = performance.now()
        this.#stoppedByLag = stops === 1
        this.#stops.push(stops)
        if (this.#stops.length > 30) this.#stops.shift()
        this.#worker = { load, lagMs, stops: this.#stops.reduce((a, b) => a + b, 0) }
    }

    isActive(now) {
        return !!this.#worker && !this.#stoppedByLag && now - this.#measuredAt < maxAgeMs
    }

    read(now, pressure, host) {
        if (!pressure || !this.isActive(now) && !(host && this.#stoppedByLag)) return
        return { ...this.#worker, ...pressure }
    }
}

export function validPerformance(sample) {
    if (!sample) return false
    const { load, lagMs, stops, queue, missed } = sample
    return [load, queue, missed].every(value => Number.isFinite(value) && value >= 0 && value <= 1)
        && Number.isFinite(lagMs) && lagMs >= 0
        && Number.isInteger(stops) && stops >= 0 && stops <= 30
}

function withinLimit(value, limit, current = 0) {
    return value <= limit || value <= limit * 2 && value <= current
}

function suitableForHosting(quality, host) {
    const { worst, jitter, losses, maxLosses, projected, worker, lagMs, stops, queue, missed } = quality
    const rttLimit = host ? host.worst + 20 : 180
    if (worst > rttLimit) return false
    if (maxLosses > 2 || losses > (host?.losses ?? 0) || !withinLimit(jitter, 40, host?.jitter)) return false

    if (projected > .9 || lagMs > 40 || stops > 1) return false
    if ((projected > .8 || lagMs > 20) && (!host?.measured || worker >= host.worker)) return false
    if (stops && (!host?.measured || host.stops < 2)) return false
    return withinLimit(queue, .2, host?.queue) && withinLimit(missed, .02, host?.missed)
}

export function hostQuality(routes, missing, performance, { incumbent = false, host } = {}) {
    let jitter = 0
    let losses = 0
    let maxLosses = 0
    let worst = 0
    let total = 0
    for (const [spread, lost, rtt] of routes) {
        jitter = Math.max(jitter, spread)
        maxLosses = Math.max(maxLosses, lost)
        if (lost > 1) losses += lost
        worst = Math.max(worst, rtt)
        total += rtt
    }
    const network = (worst + total / routes.length) / 2 + 2 * jitter + 25 * losses
    const connection = { missing, worst, jitter, losses, maxLosses }
    if (!performance) return { ...connection, cost: network, measured: false, suitable: false }

    const { load, lagMs, stops, queue, missed } = performance
    const projected = load + (incumbent ? 0 : .15)
    const worker = Math.max(0, 200 * (projected - .6), lagMs - 10, stops >= 2 ? 100 : 0)
    const cost = network + worker + 100 * queue + 300 * missed
    const quality = { ...connection, projected, worker, lagMs, stops, queue, missed }
    return { ...quality, cost, measured: true, suitable: !missing && suitableForHosting(quality, host) }
}

export function compareQuality(a, b) {
    if (a.missing !== b.missing) return a.missing - b.missing
    if (a.measured !== b.measured) return a.measured ? -1 : 1
    if (a.suitable !== b.suitable) return a.suitable ? -1 : 1
    return Math.abs(a.cost - b.cost) >= 20 ? a.cost - b.cost : 0
}
