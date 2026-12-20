import { stepsPerSecond } from '../simulation/clock'
import type { WheelTorque } from '../physics/steeringTorque'
import { defaultPreviewSettings, responseMs, scaleTorque, smoothTorque, type TorqueSettings } from './torqueSignal'

export const chartSeconds = 3
export const signThresholdNm = .01
export const chartSteps = chartSeconds * stepsPerSecond
export const radiusSteps = 12
const spikeThresholdNm = 1
const comparisonMs = 4
const comparisonSteps = comparisonMs * stepsPerSecond / 1000

type FrontContact = WheelTorque & {
    loadN: number
    contactAfterStep: boolean
    curbShare: number
}

type TorqueSample = {
    sessionId: number | null
    atMs: number
    inputMs: number
    dueMs: number
    speedMps: number
    groundSpeedMps: number
    rawNm: number
    rawAxis: number | null
    steering: number
    firstInBatch: boolean
    left: FrontContact
    right: FrontContact
}

type RecordedSample = TorqueSample & { step: number }

function windowSpan(samples: { step: number }[]) {
    if (!samples.length) return null

    const firstStep = samples[0].step
    const lastStep = samples[samples.length - 1].step
    return {
        firstStep, lastStep, sampleCount: samples.length,
        spanMs: 1000 * (lastStep - firstStep) / stepsPerSecond,
    }
}

class IsolatedSpikes {
    private count = 0
    private firstInBatch = 0
    private axisChanges = 0
    private signChanges = 0
    private lastSign = 0
    private readonly windows: { centerStep: number, rawNm: number, samples: RecordedSample[] }[] = []

    record(recent: RecordedSample[], center: RecordedSample, after: RecordedSample) {
        for (const window of this.windows) {
            if (after.step <= window.centerStep + radiusSteps) window.samples.push(after)
        }
        if (!Number.isFinite(center.rawNm)) {
            this.lastSign = 0
            return
        }
        const before = recent[(center.step - 2) % chartSteps]
        if (!(Math.abs(before.rawNm) <= spikeThresholdNm && Math.abs(center.rawNm) > spikeThresholdNm
            && Math.abs(after.rawNm) <= spikeThresholdNm)) return

        this.count++
        if (center.firstInBatch) this.firstInBatch++
        if (before.rawAxis !== null && center.rawAxis !== null && before.rawAxis !== center.rawAxis) this.axisChanges++
        const sign = Math.sign(center.rawNm)
        if (this.lastSign && sign !== this.lastSign) this.signChanges++
        this.lastSign = sign

        const size = Math.abs(center.rawNm)
        if (this.windows.length === 5 && Math.abs(this.windows[4].rawNm) >= size) return
        const samples = []
        for (let step = Math.max(1,center.step-radiusSteps); step <= after.step; step++) {
            samples.push(recent[(step-1) % chartSteps])
        }
        this.windows.push({ centerStep: center.step, rawNm: center.rawNm, samples })
        this.windows.sort((a,b) => Math.abs(b.rawNm) - Math.abs(a.rawNm))
        if (this.windows.length > 5) this.windows.pop()
    }

    strongest() {
        return this.windows.map(window => ({ ...window, span: windowSpan(window.samples) }))
    }

    summary() {
        return {
            thresholdNm: spikeThresholdNm, count: this.count, firstInBatch: this.firstInBatch,
            axisChanges: this.axisChanges, signChanges: this.signChanges,
        }
    }
}

function direction(value: number) {
    return Math.abs(value) >= signThresholdNm ? Math.sign(value) : 0
}

type ComparedSample = {
    step: number
    rawNm: number
    previewNm: number
    details: RecordedSample | null
}

type OppositeRun = {
    before: ComparedSample | null
    start: ComparedSample
    end: ComparedSample
    after: ComparedSample | null
    samples: ComparedSample[]
}

function signalPair(sample: ComparedSample | null) {
    if (!sample) return null
    const { step, rawNm, previewNm } = sample
    return { step, rawNm, previewNm }
}

class OppositeSigns {
    private readonly recent = new Array<ComparedSample>(radiusSteps)
    private current: OppositeRun | null = null
    private longest: OppositeRun | null = null

    get currentStep() { return this.current?.start.step ?? null }
    get longestStep() { return this.longest?.start.step ?? null }
    get durationMs() {
        return this.longest ? 1000 * (this.longest.end.step - this.longest.start.step + 1) / stepsPerSecond : 0
    }

    record(sample: ComparedSample) {
        const { step, rawNm, previewNm } = sample
        if (this.longest && step <= this.longest.start.step + radiusSteps) this.longest.samples.push(sample)
        if (direction(rawNm) * direction(previewNm) < 0) {
            if (!this.current) {
                const samples = []
                for (let i = Math.max(1, step - radiusSteps); i < step; i++) {
                    const previous = this.recent[i % radiusSteps]
                    if (previous) samples.push(previous)
                }
                this.current = { before: samples.at(-1) ?? null, start: sample, end: sample, after: null, samples }
            }
            this.current.end = sample
            if (this.current !== this.longest && step <= this.current.start.step + radiusSteps) {
                this.current.samples.push(sample)
            }
            if (!this.longest || step - this.current.start.step > this.longest.end.step - this.longest.start.step) {
                this.longest = this.current
            }
        } else if (this.current) {
            this.current.after = sample
            this.current = null
        }
        this.recent[step % radiusSteps] = sample
    }

    summary() {
        if (!this.longest) return null
        const { before, start, end, after } = this.longest
        return {
            startStep: start.step, endStep: end.step, durationMs: this.durationMs,
            before: signalPair(before), start: signalPair(start), end: signalPair(end), after: signalPair(after),
        }
    }

    window() {
        return this.longest?.samples.map(({ details, ...pair }) => details
            ? { ...details, previewNm: pair.previewNm }
            : { ...pair, missingDetails: 'outsideHistory' }) ?? []
    }
}

class SignalStats {
    private lastNm = NaN
    private lastSign = 0
    private peakNm = NaN
    peakStep = 0
    private maxJumpNm = NaN
    jumpStep = 0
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
    readonly recent = new Array<RecordedSample>(chartSteps)
    private readonly peak: RecordedSample[] = []
    private readonly jump: RecordedSample[] = []
    private readonly curb: RecordedSample[] = []
    private curbPeakStep = 0
    private curbPeakNm = 0
    private isolatedSpikes = new IsolatedSpikes()
    private maxChangeNm = 0
    private changeStep = 0
    readonly raw = new Float64Array(chartSteps).fill(NaN)
    readonly preview = new Float64Array(chartSteps).fill(NaN)
    private steps = 0
    private total = new SignalStats()
    private reference = this.total
    private filtered = new SignalStats()
    private skippedSteps = 0
    private clippedSteps = 0
    private opposite = new OppositeSigns()
    private lastFilteredNm = 0
    private settings: TorqueSettings = defaultPreviewSettings
    private limit = Infinity

    get cursor() { return this.steps % chartSteps }
    get count() { return Math.min(this.steps,chartSteps) }

    reset() {
        this.steps = 0
        this.total = new SignalStats()
        this.peak.length = this.jump.length = this.curb.length = 0
        this.curbPeakStep = this.curbPeakNm = 0
        this.isolatedSpikes = new IsolatedSpikes()
        this.maxChangeNm = this.changeStep = 0
        this.raw.fill(NaN)
        this.preview.fill(NaN)
        this.resetComparison()
    }

    private resetComparison() {
        this.skippedSteps = Math.max(0,this.steps - this.history.length)
        this.reference = this.skippedSteps ? new SignalStats() : this.total
        this.filtered = new SignalStats()
        this.clippedSteps = 0
        this.opposite = new OppositeSigns()
        this.lastFilteredNm = 0
    }

    get previewSettings() {
        return {
            ...this.settings, responseMs: responseMs(this.settings.smoothingPercent),
            limitNm: Number.isFinite(this.limit) ? this.limit : null,
        }
    }

    configure(settings: TorqueSettings, limitNm: number | null) {
        this.settings = settings
        this.limit = limitNm ?? Infinity
        this.resetComparison()
        for (let i = this.skippedSteps; i < this.steps; i++) {
            this.compare(this.history[i % this.history.length], i + 1)
        }
    }

    sample(sample: TorqueSample) {
        const value = Number.isFinite(sample.rawNm) ? sample.rawNm : NaN
        const current = { step: this.steps + 1, ...sample }
        this.recent[this.cursor] = current
        this.history[this.steps % this.history.length] = value
        this.raw[this.cursor] = value
        this.steps++
        this.total.record(value,this.steps)
        this.captureWindow(this.peak,this.total.peakStep,current)
        this.captureWindow(this.jump,this.total.jumpStep,current)
        const { left, right } = current
        const onCurb = (left.appliedContact && left.curbShare > 0) || (right.appliedContact && right.curbShare > 0)
        if (onCurb && Number.isFinite(value) && (!this.curbPeakStep || Math.abs(value) > Math.abs(this.curbPeakNm))) {
            this.curbPeakStep = current.step
            this.curbPeakNm = value
        }
        this.captureWindow(this.curb,this.curbPeakStep,current)
        if (this.steps >= 3) {
            const center = this.recent[(this.steps-2) % chartSteps]
            this.isolatedSpikes.record(this.recent,center,current)
        }
        this.recordChange(current)
        this.compare(value,this.steps)
        return current.step
    }

    private recordChange(current: RecordedSample) {
        const start = current.step - comparisonSteps
        if (start < 1) return
        const lower = Math.floor(start)
        const a = this.raw[(lower-1) % chartSteps]
        const b = this.raw[(Math.ceil(start)-1) % chartSteps]
        const change = Math.abs(current.rawNm - (a + (b-a) * (start-lower)))
        if (Number.isFinite(change) && (!this.changeStep || change > this.maxChangeNm)) {
            this.maxChangeNm = change
            this.changeStep = current.step
        }
    }

    private captureWindow(window: RecordedSample[], centerStep: number, current: RecordedSample) {
        if (!centerStep || current.step > centerStep + radiusSteps) return
        if (current.step === centerStep) {
            window.length = 0
            for (let step = Math.max(1,centerStep-radiusSteps); step < centerStep; step++) {
                window.push(this.recent[(step-1) % chartSteps])
            }
        }
        window.push(current)
    }

    commandCenters() {
        return {
            peak: this.total.peakStep || null, jump: this.total.jumpStep || null,
            curb: this.curbPeakStep || null,
            opposite: this.opposite.longestStep, currentOpposite: this.opposite.currentStep,
        }
    }

    extremumWindows() {
        const opposite = this.opposite.window()
        return {
            radiusSteps, radiusMs: 1000 * radiusSteps / stepsPerSecond,
            peak: this.peak.slice(), peakSpan: windowSpan(this.peak),
            jump: this.jump.slice(), jumpSpan: windowSpan(this.jump),
            curb: this.curb.slice(), curbSpan: windowSpan(this.curb),
            opposite, oppositeSpan: windowSpan(opposite),
            isolatedSpikes: this.isolatedSpikes.strongest(),
        }
    }

    private compare(value: number, step: number) {
        if (this.reference !== this.total) this.reference.record(value,step)
        const scaled = scaleTorque(value, this.settings.gainPercent)
        const filtered = smoothTorque(scaled, this.lastFilteredNm, this.settings.smoothingPercent)
        this.lastFilteredNm = Number.isFinite(filtered) ? filtered : 0
        const result = Math.max(-this.limit, Math.min(this.limit, filtered))
        if (Math.abs(filtered) > this.limit) this.clippedSteps++
        this.preview[(step - 1) % chartSteps] = result
        this.filtered.record(result,step)

        const details = this.recent[(step - 1) % chartSteps]
        this.opposite.record({ step, rawNm: value, previewNm: result, details: details.step === step ? details : null })
    }

    summary() {
        const raw = this.total.summary()
        const preview = this.filtered.summary()
        const percent = (steps: number) => preview.validSteps ? 100 * steps / preview.validSteps : null
        return {
            steps: this.steps, seconds: this.steps / stepsPerSecond, stepsPerSecond,
            signThresholdNm, invalidSteps: this.steps - raw.validSteps, raw,
            isolatedSpikes: this.isolatedSpikes.summary(),
            change: {
                intervalMs: comparisonMs, interpolated: !Number.isInteger(comparisonSteps),
                maxNm: this.changeStep ? this.maxChangeNm : null, step: this.changeStep || null,
            },
            comparison: {
                skippedSteps: this.skippedSteps,
                raw: this.reference === this.total ? raw : this.reference.summary(),
                preview,
                clippedPercent: percent(this.clippedSteps),
                slewLimitedPercent: percent(0),
                longestOppositeMs: this.opposite.durationMs,
                longestOpposite: this.opposite.summary(),
            },
        }
    }
}
