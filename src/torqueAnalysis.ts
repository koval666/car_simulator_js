import { stepsPerSecond } from './clock'

const signThresholdNm = .01
const chartSteps = 3 * stepsPerSecond

function direction(value: number) {
    return Math.abs(value) >= signThresholdNm ? Math.sign(value) : 0
}

class SignalStats {
    private lastNm = NaN
    private lastSign = 0
    private peakNm = NaN
    private peakStep = 0
    private maxJumpNm = NaN
    private jumpStep = 0
    private signChanges = 0
    private validSteps = 0

    record(value: number, step: number) {
        if (!Number.isFinite(value)) {
            this.lastNm = NaN
            this.lastSign = 0
            return
        }

        this.validSteps++
        if (!this.peakStep || Math.abs(value) > Math.abs(this.peakNm)) {
            this.peakNm = value
            this.peakStep = step
        }

        const jump = Math.abs(value - this.lastNm)
        if (Number.isFinite(jump) && (!this.jumpStep || jump > this.maxJumpNm)) {
            this.maxJumpNm = jump
            this.jumpStep = step
        }

        const sign = direction(value)
        if (sign && this.lastSign && sign !== this.lastSign) this.signChanges++
        if (sign) this.lastSign = sign
        this.lastNm = value
    }

    summary() {
        return {
            validSteps: this.validSteps,
            peakNm: this.peakStep ? this.peakNm : null,
            peakStep: this.peakStep || null,
            maxJumpNm: this.jumpStep ? this.maxJumpNm : null,
            jumpStep: this.jumpStep || null,
            signChanges: this.signChanges,
            lastNm: Number.isFinite(this.lastNm) ? this.lastNm : null,
        }
    }
}

export class TorqueAnalysis {
    private readonly history = new Float64Array(5 * 60 * stepsPerSecond)
    readonly raw = new Float64Array(chartSteps).fill(NaN)
    readonly preview = new Float64Array(chartSteps).fill(NaN)
    private steps = 0
    private total = new SignalStats()
    private reference = this.total
    private filtered = new SignalStats()
    private skippedSteps = 0
    private clippedSteps = 0
    private slewSteps = 0
    private oppositeSteps = 0
    private longestOppositeSteps = 0
    private lastPreviewNm = 0
    private delta = Infinity
    private limit = Infinity

    get cursor() { return this.steps % chartSteps }
    get count() { return Math.min(this.steps,chartSteps) }

    reset() {
        this.steps = 0
        this.total = new SignalStats()
        this.raw.fill(NaN)
        this.preview.fill(NaN)
        this.resetComparison()
    }

    private resetComparison() {
        this.skippedSteps = Math.max(0,this.steps - this.history.length)
        this.reference = this.skippedSteps ? new SignalStats() : this.total
        this.filtered = new SignalStats()
        this.clippedSteps = this.slewSteps = this.oppositeSteps = this.longestOppositeSteps = 0
        this.lastPreviewNm = 0
    }

    configure(limitNm: number, rateNmPerSecond: number) {
        this.limit = limitNm
        this.delta = rateNmPerSecond / stepsPerSecond
        this.resetComparison()
        for (let i = this.skippedSteps; i < this.steps; i++) {
            this.compare(this.history[i % this.history.length], i + 1)
        }
    }

    sample(torque: number) {
        const value = Number.isFinite(torque) ? torque : NaN
        this.history[this.steps % this.history.length] = value
        this.raw[this.cursor] = value
        this.steps++
        this.total.record(value,this.steps)
        this.compare(value,this.steps)
    }

    private compare(value: number, step: number) {
        if (this.reference !== this.total) this.reference.record(value,step)
        const target = Math.max(-this.limit,Math.min(this.limit,value))
        const change = target - this.lastPreviewNm
        const limited = Math.abs(change) > this.delta
        const result = limited ? this.lastPreviewNm + Math.sign(change) * this.delta : target
        this.preview[(step - 1) % chartSteps] = result
        this.filtered.record(result,step)
        this.lastPreviewNm = Number.isFinite(result) ? result : 0

        if (Math.abs(value) > this.limit) this.clippedSteps++
        if (limited) this.slewSteps++
        this.oppositeSteps = direction(value) * direction(result) < 0 ? this.oppositeSteps + 1 : 0
        this.longestOppositeSteps = Math.max(this.longestOppositeSteps,this.oppositeSteps)
    }

    summary() {
        const raw = this.total.summary()
        const preview = this.filtered.summary()
        const percent = (steps: number) => preview.validSteps ? 100 * steps / preview.validSteps : null
        return {
            steps: this.steps, seconds: this.steps / stepsPerSecond, stepsPerSecond,
            signThresholdNm, invalidSteps: this.steps - raw.validSteps, raw,
            comparison: {
                skippedSteps: this.skippedSteps,
                raw: this.reference === this.total ? raw : this.reference.summary(),
                preview,
                clippedPercent: percent(this.clippedSteps),
                slewLimitedPercent: percent(this.slewSteps),
                longestOppositeMs: 1000 * this.longestOppositeSteps / stepsPerSecond,
            },
        }
    }
}
