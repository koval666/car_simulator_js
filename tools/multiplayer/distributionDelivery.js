export class DeliveryProbe {
    #batches
    #retries = new Array()
    #ackBytes = 0

    constructor(count) {
        this.#batches = Array.from({ length: count }, () => new Map())
    }

    sent(to, tick, nowMs, owner, originalTick) {
        const batches = this.#batches[to]
        if (!batches.has(tick)) batches.set(tick, { sentMs: nowMs, accepted: 0, ackMs: null })
        if (originalTick === tick) return

        this.#retries.push({
            original: batches.get(originalTick), retry: batches.get(tick), bit: 1 << owner
        })
    }

    accepted(to, tick, owner) {
        const batch = this.#batches[to].get(tick)
        batch.accepted |= 1 << owner
    }

    sentReceipt(bytes) {
        this.#ackBytes += bytes
    }

    acknowledged(from, tick, mask, nowMs) {
        const batches = this.#batches[from]
        for (let age = 0; age < 32; age++) {
            if (!(mask & (1 << age))) continue
            const batch = batches.get(tick - age)
            batch.ackMs ??= nowMs
        }
    }

    report() {
        const delays = new Array()
        for (const batches of this.#batches) {
            for (const batch of batches.values()) {
                if (batch.ackMs !== null) delays.push(batch.ackMs - batch.sentMs)
            }
        }
        delays.sort((a, b) => a - b)

        let retryUseful = 0
        let retryExtra = 0
        let retryMissed = 0
        let ackLate = 0
        for (const { original, retry, bit } of this.#retries) {
            if (original.accepted & bit) {
                retryExtra++
                if (original.ackMs !== null && original.ackMs >= retry.sentMs) ackLate++
            } else if (retry.accepted & bit) {
                retryUseful++
            } else {
                retryMissed++
            }
        }

        return {
            retries: this.#retries.length, retryUseful, retryExtra, retryMissed, ackLate,
            ackBytes: this.#ackBytes, ackPackets: delays.length,
            ackP95Ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
            ackMaxMs: delays[delays.length - 1] ?? null
        }
    }
}
