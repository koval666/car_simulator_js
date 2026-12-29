import { batchWords, canUseForContact, stepMs } from './distributionFeed.js'

export const carLength = 4.3
const clearance = 0.005
export const windowMs = 100

function position(frame, atMs) {
    return frame[4] + frame[6] * (atMs - frame[3] * stepMs) / 1000
}

export function clearUntilPrediction(a, b, nowMs) {
    const commonMs = Math.min(a[3], b[3]) * stepMs
    const start = position(a, commonMs) - position(b, commonMs)
    const end = position(a, nowMs + windowMs) - position(b, nowMs + windowMs)
    return start * end > 0 && Math.min(Math.abs(start), Math.abs(end)) > carLength + clearance
}

const appearanceRange = 2 ** 16
const pairRange = appearanceRange ** 2
const acceptedFlag = 2 ** 52

function currentTick(tick, nowMs) {
    return canUseForContact(tick * 1000 / 60, nowMs)
}

class ContactWindow {
    #stableSince = -1
    #readySince = -1
    #pair = 0
    #lastMs = -Infinity
    fresh = false

    get ready() {
        return this.#readySince >= 0
    }

    update(a, b, tick, nowMs) {
        const pair = a[1] * appearanceRange + b[1]
        this.fresh = a[2] > 0 && b[2] > 0 && canUseForContact(a[3] * stepMs, nowMs)
            && canUseForContact(b[3] * stepMs, nowMs)
        if (!this.fresh || this.#pair !== pair || nowMs - this.#lastMs > windowMs) {
            this.#stableSince = -1
            this.#readySince = -1
            this.#pair = pair
        }
        this.#lastMs = nowMs
        if (!this.fresh) return

        if (this.#stableSince < 0) this.#stableSince = nowMs
        if (nowMs - this.#stableSince >= windowMs && clearUntilPrediction(a, b, nowMs)) {
            if (!this.ready) this.#readySince = tick
        } else {
            this.#readySince = -1
        }
    }

    proof(tick) {
        return this.ready ? (tick + 1) * pairRange + this.#pair : 0
    }

    accepts(proof, nowMs) {
        if (!this.ready || !proof || proof % pairRange !== this.#pair) return false

        const tick = Math.floor(proof / pairRange) - 1
        return tick >= this.#readySince && currentTick(tick, nowMs)
    }
}

class StatusInbox {
    tick = -1
    proof = 0

    receive(tick, proof, nowMs) {
        if (tick <= this.tick || !currentTick(tick, nowMs)) return false

        this.tick = tick
        this.proof = proof
        return true
    }
}

class Endpoint {
    window = new ContactWindow()
    atHost = new StatusInbox()
    decision = new StatusInbox()
    outgoing = 0
    admitted = false

    update(states, from, to, tick, nowMs) {
        this.window.update(states[from], states[to], tick, nowMs)
        this.admitted = this.window.accepts(this.decision.proof, nowMs)
        this.outgoing = this.admitted
            ? acceptedFlag + this.window.proof(this.decision.tick) : this.window.proof(tick)
    }
}

export class DistributionAgreement {
    from
    to
    #enabled
    #host
    #window = new ContactWindow()
    #decision = 0
    #grantedSince = null
    #answers = new Int32Array(16)
    #confirmedTick = -1
    admittedTick = -1
    #packet
    #endpoints = new Array()
    first = new Endpoint()
    second = new Endpoint()
    traffic = { statusBytes: 0, sent: 0, received: 0, rejected: 0 }

    constructor({ from, to, host, enabled, count }) {
        this.from = from
        this.to = to
        this.#host = host
        this.#enabled = enabled
        this.#packet = new Float64Array(batchWords(count) + 1)
        this.#endpoints[from] = this.first
        this.#endpoints[to] = this.second
    }

    get hostFresh() {
        return this.#window.fresh
    }

    update(tick, nowMs, host, a, b) {
        this.updateEndpoint(this.first, a, tick, nowMs)
        this.updateEndpoint(this.second, b, tick, nowMs)
        this.updateHost(host, tick, nowMs)
    }

    updateEndpoint(endpoint, states, tick, nowMs) {
        endpoint.update(states, this.from, this.to, tick, nowMs)
    }

    updateHost(host, tick, nowMs) {
        this.#window.update(host[this.from], host[this.to], tick, nowMs)

        if (!this.#enabled) {
            const ready = this.#window.ready && this.first.window.ready && this.second.window.ready
            this.first.admitted = this.second.admitted = ready
            this.admittedTick = ready ? tick : -1
            return
        }

        const first = this.first.atHost.proof
        const second = this.second.atHost.proof
        this.#decision = this.#window.accepts(first, nowMs) && this.#window.accepts(second, nowMs)
            ? Math.min(first, second) : 0
        if (this.#decision) this.#grantedSince ??= tick
        else this.#grantedSince = null

        this.admittedTick = this.#grantedSince !== null && this.#confirmedTick >= this.#grantedSince
            && currentTick(this.#confirmedTick, nowMs) ? this.#confirmedTick : -1
        this.#confirmedTick = -1
    }

    carriesStatus(from, to) {
        return this.#enabled && (from === this.#host && !!this.#endpoints[to]
            || to === this.#host && !!this.#endpoints[from])
    }

    attach(from, to, packet) {
        if (!this.carriesStatus(from, to)) return packet

        this.#packet.set(packet)
        this.#packet[packet.length] = from === this.#host ? this.#decision : this.#endpoints[from].outgoing
        return this.#packet.subarray(0, packet.length + 1)
    }

    sent() {
        this.traffic.statusBytes += Float64Array.BYTES_PER_ELEMENT
        this.traffic.sent++
    }

    receive(from, to, tick, proof, nowMs) {
        const inbox = from === this.#host ? this.#endpoints[to].decision : this.#endpoints[from].atHost
        const accepted = to === this.#host && proof >= acceptedFlag
        const status = accepted ? (tick + 1) * pairRange + proof % pairRange : proof
        this.traffic.received++
        if (!inbox.receive(tick, status, nowMs)) {
            this.traffic.rejected++
            return
        }

        if (!accepted) return

        const grantTick = Math.floor((proof - acceptedFlag) / pairRange) - 1
        if (this.#grantedSince === null || grantTick < this.#grantedSince || grantTick > tick) {
            this.traffic.rejected++
            return
        }

        const slot = tick % this.#answers.length
        const answer = from === this.from ? tick + 1 : -(tick + 1)
        if (this.#answers[slot] === -answer) this.#confirmedTick = Math.max(this.#confirmedTick, tick)
        this.#answers[slot] = answer
    }
}
