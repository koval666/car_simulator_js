import { forceHz, stepsPerSecond } from './clock'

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
    rawNm: number
    scaledNm: number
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

class Distribution {
    private readonly counts = new Map<number, number>()
    private count = 0
    private maxMs = 0

    record(ms: number) {
        const bin = Math.round(ms * 100)
        this.count++
        this.maxMs = Math.max(this.maxMs, ms)
        this.counts.set(bin, (this.counts.get(bin) ?? 0) + 1)
    }

    summary() {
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
    private last?: TorqueCommand

    record(command: TorqueCommand) {
        if (command.step !== null) this.accumulate(this.counts, command, 1)
        if (this.last) {
            const elapsedMs = command.sentMs - this.last.sentMs
            this.elapsedMs += elapsedMs
            this.accumulate(this.durations, this.last, elapsedMs)
        }
        this.last = command
    }

    private accumulate(totals: typeof this.counts, command: TorqueCommand, amount: number) {
        const magnitude = Math.abs(command.requestedNm - command.targetNm) > 1e-9
        const slew = Math.abs(command.targetNm - command.limitedNm) > 1e-9
        if (magnitude) totals.magnitude += amount
        if (slew) totals.slew += amount
        if (magnitude && slew) totals.both += amount
        if (magnitude || slew) totals.either += amount
    }

    summary(freshCommands: number) {
        const elapsedMs = this.elapsedMs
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

export class FfbMetrics {
    private readonly limitMetrics = new LimitMetrics()
    private readonly interval = new Distribution()
    private readonly step = new Distribution()
    private readonly pair = new Distribution()
    private readonly pairElapsed = new Distribution()
    private readonly late = new Distribution()
    private readonly age = new Distribution()
    private readonly inputAge = new Distribution()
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
    private fresh = 0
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

    sample(timing: StepTiming) {
        this.steps++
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

    limits() {
        return this.limitMetrics.summary(this.fresh)
    }

    command(command: TorqueCommand) {
        this.limitMetrics.record(command)
        if (command.step === null) return
        this.fresh++
        this.late.record(command.sentMs - command.deadlineMs)
        this.age.record(command.sentMs - command.dueMs)
        this.inputAge.record(command.sentMs - command.inputMs)
        const before = this.previous
        if (before) {
            const intervalMs = command.sentMs - before.sentMs
            this.interval.record(intervalMs)
            const events = this.events.filter(event => event.atMs <= command.sentMs)
            this.keepLongest(this.longestIntervals, { intervalMs, before, after: command, events }, item => item.intervalMs)
        }
        this.events = this.events.filter(event => event.atMs > command.sentMs)
        this.previous = command
    }

    started(command: TorqueCommand) {
        if (command.step !== null) this.starts++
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
        const hz = (count: number) => elapsedMs > 0 ? count * 1000 / elapsedMs : null
        return {
            startMs: this.startMs, elapsedMs,
            targets: { physicsHz: stepsPerSecond, pollingHz: null, frameHz: null, commandHz: forceHz, startHz: forceHz },
            actual: {
                physicsHz: hz(this.steps), pollingHz: hz(this.polls), frameHz: hz(this.frames),
                commandHz: hz(this.fresh), startHz: hz(this.starts),
            },
            counts: {
                steps: this.steps, frames: this.frames, polls: this.polls, fresh: this.fresh,
                planned: this.issued + this.skipped, issued: this.issued, starts: this.starts,
                skipped: this.skipped, maxConsecutive: this.maxConsecutive,
            },
        }
    }

    summary(now: number) {
        return {
            ...this.rates(now), skippedBy: { ...this.skippedBy },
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
