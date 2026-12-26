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
        if (this.#sentAt !== undefined && now - this.#sentAt < maxAgeMs) {
            this.#samples.push({ rtt: Math.round(rtt), sent: this.#sent, lost: !this.#received })
            if (this.#samples.length > sampleCount) this.#samples.shift()
        } else {
            this.#samples.length = 0
        }

        this.#sequence = (this.#sequence + 1) & 255
        this.#received = false
        this.#sentAt = now
        this.#sent = channel.sendTransit(new Uint8Array([probeTag, 0, this.#sequence]))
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

export function reserveQuality(routes, missing) {
    let jitter = 0
    let losses = 0
    let worst = 0
    let total = 0
    for (const [spread, lost, rtt] of routes) {
        jitter = Math.max(jitter, spread)
        if (lost > 1) losses += lost
        worst = Math.max(worst, rtt)
        total += rtt
    }
    return { missing, jitter, losses, worst, mean: total / routes.length }
}

export function compareQuality(a, b) {
    if (a.missing !== b.missing) return a.missing - b.missing
    if (Math.abs(a.jitter - b.jitter) >= 15) return a.jitter - b.jitter
    if (a.losses !== b.losses) return a.losses - b.losses
    if (Math.abs(a.worst - b.worst) >= 20) return a.worst - b.worst
    if (Math.abs(a.mean - b.mean) >= 20) return a.mean - b.mean
    return 0
}
