const ageLimitMs = 250
const words = 8

function fresh(frame, now, generation) {
    return frame && frame[0] === generation && now - frame[4] <= ageLimitMs
}

export class FleetFeed {
    #direct = new Map()
    #latest = new Map()
    #rates = new Map()
    #sequence = 0
    #id
    stale = 0
    lastUpdate
    firstUpdate
    #target
    gapMs = 0

    constructor(id) {
        this.#id = id
    }

    sample(generation, now) {
        const owner = this.#id.charCodeAt(0)
        const angle = now / 5000 + owner
        const frame = new Float64Array([
            generation, 0, owner, ++this.#sequence, now, 100 * Math.cos(angle), 100 * Math.sin(angle), 20
        ])
        this.#direct.set(this.#id, frame)
        this.#latest.set(this.#id, frame)
        return frame
    }

    batch(to, members, now, generation) {
        const packet = new Float64Array((members.length - 1) * words)
        let offset = 0
        for (const owner of [this.#id, ...members]) {
            if (owner === to || (offset && owner === this.#id)) continue
            const frame = this.#direct.get(owner)
            if (!fresh(frame, now, generation)) continue
            packet.set(frame, offset)
            offset += words
        }
        packet[1] = 1
        return packet.subarray(0, offset)
    }

    receive(from, packet, election, now) {
        const { generation, state } = election.current
        const batch = packet[1] === 1
        if (packet[0] !== generation || (batch && !election.accepts(from, packet[0]))) {
            this.stale++
            return 'stale'
        }

        if (String.fromCharCode(packet[2]) !== from || !fresh(packet, now, generation)) return
        if (batch) {
            if (this.lastUpdate && packet[3] <= this.lastUpdate.sequence && from === this.lastUpdate.from) return
            if (this.lastUpdate && this.#target && !this.firstUpdate) {
                this.gapMs = Math.max(this.gapMs, now - this.lastUpdate.at)
            }
            this.lastUpdate = { at: now, sequence: packet[3], generation, from }
            if (generation === this.#target) this.firstUpdate ??= this.lastUpdate
        }

        for (let offset = 0; offset < packet.length; offset += words) {
            const frame = packet.subarray(offset, offset + words)
            const owner = String.fromCharCode(frame[2])
            if (!fresh(frame, now, generation) || (batch && !state.members.includes(owner))) continue

            if (!batch && (this.#direct.get(owner)?.[3] ?? 0) < frame[3]) this.#direct.set(owner, frame)
            if ((this.#latest.get(owner)?.[3] ?? 0) >= frame[3]) continue
            this.#latest.set(owner, frame)
            if (!this.#rates.has(owner)) this.#rates.set(owner, [])
            this.#rates.get(owner).push(now)
        }
    }

    startMeasurement(target) {
        this.#target = target
        this.gapMs = 0
        this.firstUpdate = null
    }

    hasDirect(id, now, generation) {
        return fresh(this.#direct.get(id), now, generation)
    }

    ready(members, now, generation) {
        return members.every(id => this.hasDirect(id, now, generation))
    }

    report(members, now, generation) {
        let seen = 0
        let hz = Infinity
        let ageMs = 0
        for (const owner of members) {
            const frame = this.#latest.get(owner)
            if (fresh(frame, now, generation)) seen++
            if (owner === this.#id) continue
            if (frame) ageMs = Math.max(ageMs, now - frame[4])
            const times = this.#rates.get(owner) ?? []
            while (times.length && now - times[0] > 1000) times.shift()
            hz = Math.min(hz, times.length)
        }
        return { seen, hz: Number.isFinite(hz) ? hz : 0, ageMs: ageMs || null }
    }
}
