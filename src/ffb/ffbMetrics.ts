import { forceHz, stepsPerSecond } from '../simulation/clock'
import { signThresholdNm } from './torqueAnalysis'

const thresholdMps = .05

export type StepTiming = {
    step: number
    dueMs: number
    startedMs: number
    completedMs: number
    inputMs: number
    lagMs: number
    first: boolean
}

export type IssuedCommand = {
    session: number
    step: number | null
    inputMs: number
    dueMs: number
    atMs: number
    deadlineMs: number
    groundSpeedMps: number | null
    rawNm: number
    scaledNm: number
    lowSpeedFactor: number | null
    adjustedNm: number
    requestedNm: number
    sentMs: number
    targetNm: number
    limitedNm: number
    logical: number
    acknowledgedMs?: number
    startSentMs?: number
    startMs?: number
    expiresMs?: number
    startAcknowledgedMs?: number
}

export type TorqueCommand = IssuedCommand & { acknowledgedMs: number }

export class Distribution {
    private readonly counts = new Map<number, number>()
    private count = 0
    private maxMs = 0

    record(ms: number) {
        const bin = Math.round(ms * 100)
        this.count++
        this.maxMs = Math.max(this.maxMs, ms)
        this.counts.set(bin, (this.counts.get(bin) ?? 0) + 1)
    }

    summary(includeLowerTail = false) {
        const bins = [...this.counts.keys()].sort((a,b) => a-b)
        const percentile = (p: number) => {
            let remaining = Math.ceil(this.count * p)
            for (const bin of bins) {
                remaining -= this.counts.get(bin)!
                if (remaining <= 0) return Math.min(bin / 100, this.maxMs)
            }
            return null
        }
        return {
            ...(includeLowerTail ? { p01Ms: percentile(.01), p05Ms: percentile(.05) } : {}),
            count: this.count, p50Ms: percentile(.5), p95Ms: percentile(.95),
            p99Ms: percentile(.99), maxMs: this.count ? this.maxMs : null,
        }
    }
}

export type SkipReason = 'timer' | 'stop' | 'noSample' | 'pendingMagnitude' | 'pendingStart' | 'expired' | 'foreignSession'
export type Skip = { reason: SkipReason, count: number, atMs: number, deadlineMs: number }
type Interval = {
    intervalMs: number
    before: TorqueCommand
    after: TorqueCommand
    events: Skip[]
}

class LimitMetrics {
    private readonly counts = { magnitude: 0, slew: 0, both: 0, either: 0 }
    private readonly durations = { magnitude: 0, slew: 0, both: 0, either: 0 }
    private elapsedMs = 0
    freshCommands = 0

    recordCommand(command: TorqueCommand) {
        this.freshCommands++
        this.accumulate(this.counts, command, 1)
    }

    recordDuration(command: TorqueCommand, elapsedMs: number) {
        this.elapsedMs += elapsedMs
        this.accumulate(this.durations, command, elapsedMs)
    }

    private accumulate(totals: typeof this.counts, command: TorqueCommand, amount: number) {
        const magnitude = Math.abs(command.requestedNm - command.targetNm) > 1e-9
        const slew = Math.abs(command.targetNm - command.limitedNm) > 1e-9
        if (magnitude) totals.magnitude += amount
        if (slew) totals.slew += amount
        if (magnitude && slew) totals.both += amount
        if (magnitude || slew) totals.either += amount
    }

    summary() {
        const { freshCommands, elapsedMs } = this
        const group = (key: keyof typeof this.counts) => ({
            commands: this.counts[key], ms: this.durations[key],
            commandPercent: freshCommands ? 100 * this.counts[key] / freshCommands : null,
            timePercent: elapsedMs ? 100 * this.durations[key] / elapsedMs : null,
        })
        return {
            freshCommands, elapsedMs,
            magnitude: group('magnitude'), slew: group('slew'), both: group('both'), either: group('either'),
        }
    }
}

type OutputPair = { step: number, rawNm: number, outputNm: number }

class OutputOpposite {
    private steps = 0
    private currentStart?: OutputPair
    private longest?: { start: OutputPair, end: OutputPair }

    constructor(private readonly thresholdNm: number) {}

    get currentStep() { return this.currentStart?.step ?? null }
    get longestStep() { return this.longest?.start.step ?? null }
    get longestEndStep() { return this.longest?.end.step ?? null }

    record(step: number, rawNm: number, outputNm: number) {
        if (rawNm * outputNm >= 0 || Math.abs(rawNm) < this.thresholdNm || Math.abs(outputNm) < this.thresholdNm) {
            this.currentStart = undefined
            return
        }

        this.steps++
        const start = this.currentStart ??= { step, rawNm, outputNm }
        const longest = this.longest
        if (!longest || step - start.step > longest.end.step - longest.start.step) {
            this.longest = { start, end: { step, rawNm, outputNm } }
        }
    }

    summary() {
        const run = this.longest
        const longestMs = run ? 1000 * (run.end.step - run.start.step + 1) / stepsPerSecond : 0
        return {
            signThresholdNm: this.thresholdNm, steps: this.steps,
            totalMs: 1000 * this.steps / stepsPerSecond, longestMs,
            longest: run ? {
                startStep: run.start.step, endStep: run.end.step, durationMs: longestMs,
                start: run.start, end: run.end,
            } : null,
        }
    }
}

export class FfbMetrics {
    private readonly limitMetrics = new LimitMetrics()
    private readonly stationary = new LimitMetrics()
    private readonly moving = new LimitMetrics()
    private readonly initial = new LimitMetrics()
    private readonly opposite = new OutputOpposite(signThresholdNm)
    private readonly strictOpposite = new OutputOpposite(0)
    private readonly interval = new Distribution()
    private readonly step = new Distribution()
    private readonly pair = new Distribution()
    private readonly pairElapsed = new Distribution()
    private readonly late = new Distribution()
    private readonly age = new Distribution()
    private readonly inputAge = new Distribution()
    private readonly magnitudeAck = new Distribution()
    private readonly startAck = new Distribution()
    private readonly sequenceAck = new Distribution()
    private readonly sequenceAge = new Distribution()
    private readonly dispatchBudget = new Distribution()
    private lateConfirmations = 0
    private readonly lag = new Distribution()
    private readonly skippedBy = {
        timer: 0, stop: 0, noSample: 0, pendingMagnitude: 0, pendingStart: 0, expired: 0, foreignSession: 0,
    }
    private readonly longestIntervals: Interval[] = []
    private readonly longestGaps: (Interval & { gapMs: number })[] = []
    private events: Skip[] = []
    private playbackEvents: Skip[] = []
    private previous?: TorqueCommand
    private previousStart?: TorqueCommand
    private oddStep?: StepTiming
    private fallbackStartMs?: number
    private fallbackMs = 0
    private fallbackCount = 0
    private steps = 0
    private frames = 0
    private polls = 0
    private starts = 0
    private consecutive = 0
    private maxConsecutive = 0
    private endMs?: number
    private issued = 0
    skipped = 0

    constructor(private readonly startMs: number) {}

    frame(polled: boolean) {
        this.frames++
        if (polled) this.polls++
    }

    sample(timing: StepTiming, rawNm: number, outputNm: number) {
        this.steps++
        this.opposite.record(timing.step, rawNm, outputNm)
        this.strictOpposite.record(timing.step, rawNm, outputNm)
        const durationMs = timing.completedMs - timing.startedMs
        this.step.record(durationMs)
        this.lag.record(timing.lagMs)
        if (timing.step % 2) this.oddStep = timing
        else if (this.oddStep) {
            this.pair.record(this.oddStep.completedMs - this.oddStep.startedMs + durationMs)
            this.pairElapsed.record(timing.completedMs - this.oddStep.startedMs)
            this.oddStep = undefined
        }
    }

    skip(reason: SkipReason, count: number, atMs: number, deadlineMs: number) {
        this.skippedBy[reason] += count
        this.skipped += count
        this.consecutive += count
        this.maxConsecutive = Math.max(this.maxConsecutive, this.consecutive)
        const event = { reason, count, atMs, deadlineMs }
        this.events.push(event)
        this.playbackEvents.push(event)
        return event
    }

    issue() {
        this.issued++
        this.consecutive = 0
    }

    get currentOutputOppositeStep() { return this.opposite.currentStep }
    get longestOutputOppositeStep() { return this.opposite.longestStep }
    get longestOutputOppositeEndStep() { return this.opposite.longestEndStep }

    outputOpposite() {
        return { ...this.opposite.summary(), strict: this.strictOpposite.summary() }
    }

    limits() {
        return {
            ...this.limitMetrics.summary(),
            bySpeed: {
                thresholdMps, initial: this.initial.summary(),
                stationary: this.stationary.summary(), moving: this.moving.summary(),
            },
        }
    }

    private limitsFor(command: TorqueCommand) {
        if (command.groundSpeedMps === null) return this.initial
        return command.groundSpeedMps < thresholdMps ? this.stationary : this.moving
    }

    command(command: TorqueCommand) {
        const before = this.previous
        this.previous = command
        if (before) {
            const elapsedMs = command.sentMs - before.sentMs
            this.limitMetrics.recordDuration(before, elapsedMs)
            this.limitsFor(before).recordDuration(before, elapsedMs)
        }
        if (command.step === null) return

        this.limitMetrics.recordCommand(command)
        this.limitsFor(command).recordCommand(command)
        this.late.record(command.sentMs - command.deadlineMs)
        this.age.record(command.sentMs - command.dueMs)
        this.inputAge.record(command.sentMs - command.inputMs)
        this.magnitudeAck.record(command.acknowledgedMs - command.sentMs)
        this.dispatchBudget.record(Math.max(0, command.deadlineMs + 1000 / forceHz - command.sentMs))
        if (before && before.step !== null) {
            const intervalMs = command.sentMs - before.sentMs
            this.interval.record(intervalMs)
            const events = this.events.filter(event => event.atMs <= command.sentMs)
            this.keepLongest(this.longestIntervals, { intervalMs, before, after: command, events }, item => item.intervalMs)
        }
        this.events = this.events.filter(event => event.atMs > command.sentMs)
    }

    started(command: TorqueCommand) {
        if (command.step !== null) {
            this.starts++
            const confirmedMs = command.startAcknowledgedMs!
            this.startAck.record(confirmedMs - command.startSentMs!)
            this.sequenceAck.record(confirmedMs - command.sentMs)
            this.sequenceAge.record(confirmedMs - command.dueMs)
            if (confirmedMs >= command.deadlineMs + 1000 / forceHz) this.lateConfirmations++
        }
        const before = this.previousStart
        if (before) {
            const intervalMs = command.sentMs - before.sentMs
            const gapMs = Math.max(0, command.startMs! - before.expiresMs!)
            if (gapMs > 0) {
                const events = this.playbackEvents.filter(event => event.atMs <= command.startMs!)
                this.keepLongest(this.longestGaps, { intervalMs, gapMs, before, after: command, events }, item => item.gapMs)
            }
        }
        this.playbackEvents = this.playbackEvents.filter(event => event.atMs > command.startMs!)
        this.previousStart = command
    }

    private keepLongest<T extends Interval>(list: T[], item: T, duration: (item: T) => number) {
        if (list.length === 5 && duration(list[4]) >= duration(item)) return
        list.push(item)
        list.sort((a,b) => duration(b) - duration(a))
        if (list.length > 5) list.pop()
    }

    timerFallback(active: boolean, now: number) {
        if (active && this.fallbackStartMs === undefined) {
            this.fallbackStartMs = now
            this.fallbackCount++
        } else if (!active && this.fallbackStartMs !== undefined) {
            this.fallbackMs += now - this.fallbackStartMs
            this.fallbackStartMs = undefined
        }
    }

    stop(now: number) {
        this.timerFallback(false, now)
        this.endMs = now
    }

    measuredUntilMs(now: number) {
        return this.endMs ?? now
    }

    rates(now: number) {
        const elapsedMs = this.measuredUntilMs(now) - this.startMs
        const fresh = this.limitMetrics.freshCommands
        const hz = (count: number) => elapsedMs > 0 ? count * 1000 / elapsedMs : null
        return {
            startMs: this.startMs, elapsedMs,
            targets: { physicsHz: stepsPerSecond, pollingHz: null, frameHz: null, commandHz: forceHz, startHz: forceHz },
            actual: {
                physicsHz: hz(this.steps), pollingHz: hz(this.polls), frameHz: hz(this.frames),
                commandHz: hz(fresh), startHz: hz(this.starts),
            },
            counts: {
                steps: this.steps, frames: this.frames, polls: this.polls, fresh,
                planned: this.issued + this.skipped, issued: this.issued, starts: this.starts,
                skipped: this.skipped, maxConsecutive: this.maxConsecutive,
            },
        }
    }

    summary(now: number) {
        return {
            ...this.rates(now), skippedBy: { ...this.skippedBy },
            transport: {
                periodMs: 1000 / forceHz, lateConfirmations: this.lateConfirmations,
                magnitudeAck: this.magnitudeAck.summary(), startAck: this.startAck.summary(),
                sequenceAck: this.sequenceAck.summary(), sequenceAge: this.sequenceAge.summary(),
                dispatchBudget: this.dispatchBudget.summary(true),
            },
            timerFallback: {
                activations: this.fallbackCount,
                activeMs: this.fallbackMs + (this.fallbackStartMs === undefined ? 0 : now - this.fallbackStartMs),
            },
            interval: this.interval.summary(), step: this.step.summary(),
            pair: this.pair.summary(), pairElapsed: this.pairElapsed.summary(),
            lateness: this.late.summary(), age: this.age.summary(), inputAge: this.inputAge.summary(),
            lag: this.lag.summary(), longestIntervals: this.longestIntervals, longestGaps: this.longestGaps,
            trailingEvents: this.events,
        }
    }
}
