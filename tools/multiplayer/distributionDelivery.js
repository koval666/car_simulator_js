function trackOwner(owner) {
    return {
        owner, ageMs: null, accepted: false, cancelTick: null,
        ackTick: null, retryTick: null, retryDeliveryMs: null
    }
}

export class DeliveryProbe {
    #batches
    #retries = new Array()
    #ackBytes = 0

    #partialBatches = 0
    #displayOnly = 0
    #cancelled = 0
    #falseCancellations = 0
    #trace

    constructor({ count, target, profile, durationMs }) {
        if (profile.partial) {
            this.#trace = {
                to: target.to, midpoint: durationMs * 30 / 1000, targetTick: null, observedMask: 0,
                received: trackOwner(1), refused: trackOwner(target.from)
            }
        }
        this.#batches = Array.from({ length: count }, () => new Map())
    }

    sent(to, tick, nowMs, owner, originalTick) {
        const batches = this.#batches[to]
        if (!batches.has(tick)) batches.set(tick, { sentMs: nowMs, accepted: 0, ackMs: null })
        const trace = this.#trace
        if (trace && to === trace.to && tick >= trace.midpoint && owner === trace.refused.owner) {
            trace.targetTick ??= tick
        }
        if (originalTick === tick) return

        const tracked = this.#tracked(to, originalTick, owner)
        if (tracked) tracked.retryTick = tick

        this.#retries.push({
            original: batches.get(originalTick), retry: batches.get(tick), bit: 1 << owner
        })
    }

    #tracked(to, tick, owner) {
        const trace = this.#trace
        if (!trace || to !== trace.to || tick !== trace.targetTick) return
        if (owner === trace.received.owner) return trace.received
        if (owner === trace.refused.owner) return trace.refused
    }

    observed(to, tick, owner, ageMs) {
        const trace = this.#trace
        if (!trace || to !== trace.to || tick !== trace.targetTick) return

        trace.observedMask |= 1 << owner
        const tracked = this.#tracked(to, tick, owner)
        if (tracked) tracked.ageMs = ageMs
    }

    accepted(to, tick, owner, nowMs) {
        const batch = this.#batches[to].get(tick)
        batch.accepted |= 1 << owner

        const trace = this.#trace
        if (!trace || to !== trace.to) return
        const tracked = this.#tracked(to, tick, owner)
        if (tracked) tracked.accepted = true
        for (const state of [trace.received, trace.refused]) {
            if (state.owner === owner && state.retryTick === tick) state.retryDeliveryMs = nowMs - batch.sentMs
        }
    }

    cancelled(to, tick, owner, nowMs) {
        this.#cancelled++
        const batch = this.#batches[to].get(tick)
        if (!(batch.accepted & (1 << owner))) this.#falseCancellations++
        const tracked = this.#tracked(to, tick, owner)
        if (tracked) {
            tracked.cancelTick = Math.floor(nowMs * 60 / 1000)
            tracked.ackTick = tick
        }
    }

    partialBatch() {
        this.#partialBatches++
    }

    displayed() {
        this.#displayOnly++
    }

    partialReport() {
        const { to, targetTick, received, refused, observedMask } = this.#trace
        const acceptedMask = this.#batches[to].get(targetTick)?.accepted ?? 0
        return {
            to, targetTick, acceptedMask, rejectedMask: observedMask & ~acceptedMask,
            ackBytes: this.#ackBytes, received, refused
        }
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
            partialBatches: this.#partialBatches, displayOnly: this.#displayOnly,
            cancelled: this.#cancelled, falseCancellations: this.#falseCancellations,
            ackBytes: this.#ackBytes, ackPackets: delays.length,
            ackP95Ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
            ackMaxMs: delays[delays.length - 1] ?? null
        }
    }
}
