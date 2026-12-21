export const nodeCount = 3
export const stateBytes = 64
const words = stateBytes / Float64Array.BYTES_PER_ELEMENT
const batchHeader = 4
const maxAgeMs = 250
const periods = [1, 2, 4, 12, 30]
const enter = [30 ** 2, 100 ** 2, 300 ** 2, 1000 ** 2]
const leave = [40 ** 2, 120 ** 2, 350 ** 2, 1100 ** 2]

function distanceSquared(a, b) {
    const dx = a[4] - b[4]
    const dz = a[5] - b[5]
    const vx = a[6] - b[6]
    const vz = a[7] - b[7]
    const speedSquared = vx * vx + vz * vz
    const approach = -(dx * vx + dz * vz)
    const seconds = approach > 0 ? Math.min(0.5, approach / speedSquared) : 0
    return (dx + vx * seconds) ** 2 + (dz + vz * seconds) ** 2
}

function nextBand(previous, distance) {
    let band = previous
    while (band > 0 && distance <= enter[band - 1]) band--
    while (band < leave.length && distance > leave[band]) band++
    return band
}

function fresh(state, nowMs) {
    return state[2] > 0 && nowMs - state[3] * 2 <= maxAgeMs
}

function priority(a, b) {
    return a.band - b.band || a.sentTick - b.sentTick
}

class Recipient {
    #routes
    #id
    #due = new Array()
    #packet
    #rates
    #freeMs = 0
    #bytesPerMs

    constructor(id, count, congested) {
        this.#id = id
        this.#routes = Array.from({ length: count }, (_, owner) => ({
            owner, band: 0, sentTick: -1, sequence: 0, dueTick: 0
        }))
        this.#packet = new Float64Array(batchHeader + words * (count - 1))
        this.#rates = new Uint8Array(this.#packet.buffer, 16, count)
        this.#bytesPerMs = congested ? this.#packet.byteLength * 60 * 0.55 / 1000 : 0
    }

    adjust(owner, distance) {
        const route = this.#routes[owner]
        const band = nextBand(route.band, distance)
        if (route.band === band) return

        route.band = band
        route.dueTick = 0
    }

    forward(states, tick, nowMs, host, send, metrics) {
        const due = this.#due
        due.length = 0
        for (const route of this.#routes) {
            if (route.owner === this.#id || tick < route.dueTick) continue
            const state = states[route.owner]
            if (fresh(state, nowMs) && state[2] > route.sequence) due.push(route)
        }
        if (!due.length) return

        let count = due.length
        let releaseMs = 0
        if (this.#bytesPerMs) {
            const startMs = Math.max(nowMs, this.#freeMs)
            const available = (nowMs + 2000 / 60 - startMs) * this.#bytesPerMs
            const capacity = Math.max(0, Math.floor((available - batchHeader * 8) / stateBytes))
            if (count > capacity) {
                metrics.dropped(host, this.#id, 'congested', count - capacity, host)
                if (!capacity) return
                due.sort(priority)
                count = capacity
            }
            releaseMs = startMs + (batchHeader * 8 + count * stateBytes) / this.#bytesPerMs
        }

        this.#packet[0] = tick * 2 + host
        this.#packet[1] = releaseMs
        for (let i = 0; i < count; i++) {
            const { owner, band } = due[i]
            this.#rates[owner] = 60 / periods[band]
            this.#packet.set(states[owner], batchHeader + i * words)
        }
        const packet = this.#packet.subarray(0, batchHeader + count * words)
        if (!send(host, this.#id, packet, count)) return

        if (releaseMs) {
            this.#freeMs = releaseMs
            metrics.queued(host, this.#id, Math.ceil((releaseMs - nowMs) * this.#bytesPerMs), host)
        }
        for (let i = 0; i < count; i++) {
            const route = due[i]
            route.sentTick = tick
            route.dueTick = tick + periods[route.band]
            route.sequence = states[route.owner][2]
        }
    }
}

export class DistributionFeed {
    #owners
    #states
    #recipients
    #adaptive
    #nextUpdate = 0
    #metrics
    host = 0

    constructor(count, mode, fault, metrics) {
        this.#metrics = metrics
        this.#adaptive = mode === 'adaptive'
        this.#owners = Array.from({ length: count }, () => new Float64Array(1 + words))
        this.#states = Array.from({ length: count }, (_, id) =>
            Array.from({ length: count }, (_, owner) =>
                id === owner ? this.#owners[id].subarray(1) : new Float64Array(words)))
        this.#recipients = this.#createRecipients(fault)
    }

    #createRecipients(fault) {
        return this.#owners.map((_, id) => id < nodeCount
            ? null : new Recipient(id, this.#owners.length, fault === 'congested'))
    }

    switchHost(nowMs, fault) {
        this.host = 1
        this.#recipients = this.#createRecipients(fault)
        this.#nextUpdate = 0
        this.#metrics.switched(nowMs, this.host)
    }

    sample(tick, step, sample) {
        for (let id = 0; id < this.#owners.length; id++) {
            const { x, z, vx, vz } = sample(id, step)
            const packet = this.#owners[id]
            packet[0] = tick * 2 + this.host
            packet[1] = id
            packet[2] = 1
            packet[3] = tick + 1
            packet[4] = step
            packet[5] = x
            packet[6] = z
            packet[7] = vx
            packet[8] = vz
        }
    }

    #updateRates(states, nowMs) {
        for (let id = nodeCount; id < states.length; id++) {
            for (let other = 0; other < id; other++) {
                const a = states[id]
                const b = states[other]
                const distance = fresh(a, nowMs) && fresh(b, nowMs) ? distanceSquared(a, b) : 0
                this.#recipients[id].adjust(other, distance)
                this.#recipients[other]?.adjust(id, distance)
            }
        }
    }

    publish(tick, nowMs, send) {
        for (let from = 0; from < this.#owners.length; from++) {
            for (let to = 0; to < nodeCount; to++) {
                if (from !== to) send(from, to, this.#owners[from], 1)
            }
        }

        const states = this.#states[this.host]
        if (this.#adaptive && tick >= this.#nextUpdate) {
            this.#updateRates(states, nowMs)
            this.#nextUpdate = tick + 6
        }
        for (let id = nodeCount; id < states.length; id++) {
            this.#recipients[id].forward(states, tick, nowMs, this.host, send, this.#metrics)
        }
    }

    receive(from, to, packet, nowMs) {
        const batch = to >= nodeCount
        if (packet[0] % 2 !== this.host || (batch && from !== this.host)) {
            this.#metrics.rejected(to, 'generation', this.host)
            return
        }

        const rates = batch ? new Uint8Array(packet.buffer, 16, this.#owners.length) : null
        for (let i = batch ? batchHeader : 1; i < packet.length; i += words) {
            const owner = packet[i]
            if (owner === to || (!batch && owner !== from) || packet[i + 1] !== 1) continue

            const latest = this.#states[to][owner]
            const sequence = packet[i + 2]
            const sourceMs = packet[i + 3] * 2
            if (sequence === latest[2]) {
                this.#metrics.rejected(to, 'duplicate', this.host)
            } else if (sequence < latest[2] || nowMs - sourceMs > maxAgeMs) {
                this.#metrics.rejected(to, 'late', this.host)
            } else {
                for (let j = 0; j < words; j++) latest[j] = packet[i + j]
                this.#metrics.accepted(to, owner, sourceMs, 1000 / (rates?.[owner] ?? 60), this.host, nowMs)
            }
        }
    }
}
