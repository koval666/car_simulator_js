const windowTicks = 6

export function batchCapacity(forwardBytes) {
    return Math.max(1, Math.floor(1100 / forwardBytes))
}

export class ForwardBudget {
    #queueLimit
    #hostBytes
    #stateBytes
    #maximum
    #limit
    #ticks = 0
    #backlogged = 0

    constructor(queueLimit, hostBytes, stateBytes) {
        this.#queueLimit = queueLimit
        this.#hostBytes = hostBytes
        this.#stateBytes = stateBytes
        this.#maximum = Math.floor((queueLimit - hostBytes) / stateBytes)
        this.#limit = this.#maximum
    }

    capacity(queued) {
        this.#adjust(queued)
        const remaining = this.#queueLimit - queued - this.#hostBytes
        if (remaining < 0) return 0
        return 1 + Math.min(this.#limit, Math.floor(remaining / this.#stateBytes))
    }

    #adjust(queued) {
        if (queued > 0) this.#backlogged++
        if (++this.#ticks < windowTicks) return

        if (this.#backlogged >= 2 && this.#limit > 1) {
            this.#limit = Math.max(1, Math.floor(this.#limit * 0.75))
        } else if (!this.#backlogged) {
            this.#limit = Math.min(this.#maximum, this.#limit + 1)
        }
        this.#ticks = this.#backlogged = 0
    }
}
