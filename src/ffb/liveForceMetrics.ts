import { Distribution } from './ffbMetrics'
import type { Display } from '../simulation/simulationProtocol'

export type ForceLevels = { scaledUnits: number, requestedUnits: number, peakLimitedUnits: number, units: number }

export type LiveCommand = ForceLevels & Partial<NonNullable<Display['forceTiming']>> & {
    publishedMs?: number
    receivedMs?: number
    ackSentMs?: number
    selectedMs?: number
    chartVisible?: boolean
    step?: number
    inputMs?: number
    steeringNm?: number
    steering?: number
    forceDetails?: Display['forceDetails']
    dueMs: number
    deadlineMs: number
    sentMs: number
    magnitudeDoneMs?: number
    startSentMs?: number
    startMs?: number
    failedMs?: number
}

class Rate {
    private first?: number
    private last?: number
    private count = 0
    private readonly intervals = new Distribution()

    record(ms: number) {
        this.first ??= ms
        if (this.last !== undefined) this.intervals.record(ms - this.last)
        this.last = ms
        this.count++
    }

    get hz() {
        const span = (this.last ?? 0) - (this.first ?? 0)
        return span > 0 ? (this.count - 1) * 1000 / span : null
    }

    summary() {
        return { count: this.count, hz: this.hz, intervals: this.intervals.summary() }
    }
}

class EventWindow {
    private value = 0
    private samples: LiveCommand[] = []
    private remaining = 0

    observe(commands: LiveCommand[], value: number) {
        if (value > this.value) {
            this.value = value
            this.samples = commands.slice(-126)
            this.remaining = 125
        } else if (this.remaining > 0) {
            this.samples.push(commands.at(-1)!)
            this.remaining--
        }
    }

    summary() {
        return { value: this.value, samples: this.samples }
    }
}

export class LiveForceMetrics {
    readonly polls = new Rate()
    readonly output = new Rate()
    readonly commands: LiveCommand[] = []
    readonly magnitude = new Rate()
    readonly start = new Rate()
    readonly chartVisible = new Distribution()
    readonly chartHidden = new Distribution()
    private readonly visibleIntervals = new Distribution()
    private readonly hiddenIntervals = new Distribution()
    private readonly magnitudeTime = new Distribution()
    private readonly startTime = new Distribution()
    private readonly inputAge = new Distribution()
    private readonly stepAge = new Distribution()
    private readonly snapshots = new Rate()
    private readonly completionLag = new Distribution()
    private readonly packaging = new Distribution()
    private readonly delivery = new Distribution()
    private readonly roundTrip = new Distribution()
    private readonly selection = new Distribution()
    private previousPublication?: number
    private blocked = 0
    superseded = 0
    private readonly largestGap = new EventWindow()
    private readonly largestDrop = new EventWindow()
    private readonly largestExcess = new EventWindow()
    private readonly largestChange = new EventWindow()
    private riseLimited = 0
    private readonly highestTorque = new EventWindow()
    private readonly timeline: LiveCommand[] = []
    private nextSampleMs = 0
    private first?: LiveCommand
    private clipped = 0
    private late = 0
    missedPeriods = 0
    unchanged = 0
    pending?: LiveCommand

    recordChart(at: number, visible: boolean, costMs: number) {
        const cost = visible ? this.chartVisible : this.chartHidden
        cost.record(costMs)
        const current = this.commands.at(-1)
        if (!current || current.startMs !== at || current.chartVisible !== undefined) return
        current.chartVisible = visible
        const previous = this.commands.at(-2)
        if (previous?.chartVisible !== visible) return
        const intervals = visible ? this.visibleIntervals : this.hiddenIntervals
        intervals.record(at - previous.startMs!)
    }

    receive(frame: Display, publishedMs: number, receivedMs: number) {
        this.snapshots.record(receivedMs)
        this.delivery.record(receivedMs - publishedMs)
        const timing = frame.forceTiming
        if (timing) {
            this.completionLag.record(timing.completedMs - frame.current.dueMs)
            this.packaging.record(publishedMs - timing.completedMs)
            if (timing.blockedStep !== undefined) this.blocked++
            if (this.previousPublication !== undefined && timing.previousAckMs !== undefined) {
                this.roundTrip.record(timing.previousAckMs - this.previousPublication)
            }
        }
        this.previousPublication = publishedMs
    }

    begin(command: LiveCommand) {
        if (command.selectedMs !== undefined && command.receivedMs !== undefined) {
            this.selection.record(command.selectedMs - command.receivedMs)
        }
        this.pending = command
        this.magnitude.record(command.sentMs)
    }

    magnitudeDone(ms: number) {
        const command = this.pending!
        command.magnitudeDoneMs = ms
        this.magnitudeTime.record(ms - command.sentMs)
    }

    starting(ms: number) {
        this.pending!.startSentMs = ms
        this.start.record(ms)
    }

    complete(ms: number) {
        const command = this.pending!
        this.pending = undefined
        command.startMs = ms
        this.startTime.record(ms - command.startSentMs!)
        this.output.record(ms)
        if (ms >= command.deadlineMs) this.late++
        if (command.inputMs !== undefined) {
            this.inputAge.record(ms - command.inputMs)
            this.stepAge.record(ms - command.dueMs)
        }
        const previous = this.commands.at(-1)
        this.first ??= command
        this.commands.push(command)
        if (this.commands.length > 500) this.commands.shift()
        const excess = Math.abs(command.requestedUnits) - Math.abs(command.peakLimitedUnits)
        if (command.units !== command.peakLimitedUnits) this.riseLimited++
        if (previous) this.largestChange.observe(this.commands, Math.abs(command.units - previous.units))
        if (excess > 0) this.clipped++
        this.largestExcess.observe(this.commands, excess)
        this.largestGap.observe(this.commands, previous ? ms - previous.startMs! : 0)
        if (command.steeringNm !== undefined) {
            if (command.dueMs >= this.nextSampleMs) {
                this.timeline.push(command)
                if (this.timeline.length > 3600) this.timeline.shift()
                this.nextSampleMs = command.dueMs + 50
            }
            this.highestTorque.observe(this.commands, Math.abs(command.steeringNm))
            let drop = 0
            for (let i = this.commands.length - 2; i >= 0; i--) {
                const before = this.commands[i]
                if (command.dueMs - before.dueMs > 40 || before.steeringNm === undefined) break
                drop = Math.max(drop, Math.abs(before.steeringNm) - Math.abs(command.steeringNm))
            }
            this.largestDrop.observe(this.commands, drop)
        }
    }

    summary() {
        const first = this.first
        const last = this.commands.at(-1)
        const span = first && last ? last.sentMs - first.sentMs : 0
        const output = this.output.summary()
        return {
            physicsHz: span > 0 && first?.step !== undefined && last?.step !== undefined
                ? (last.step - first.step) * 1000 / span : null,
            snapshots: this.snapshots.summary(), blocked: this.blocked, superseded: this.superseded,
            completionLag: this.completionLag.summary(), packaging: this.packaging.summary(),
            delivery: this.delivery.summary(), roundTrip: this.roundTrip.summary(), selection: this.selection.summary(),
            polls: this.polls.summary(), magnitude: this.magnitude.summary(), start: this.start.summary(), output,
            chartVisible: this.chartVisible.summary(), chartHidden: this.chartHidden.summary(),
            visibleIntervals: this.visibleIntervals.summary(), hiddenIntervals: this.hiddenIntervals.summary(),
            magnitudeTime: this.magnitudeTime.summary(), startTime: this.startTime.summary(),
            inputAge: this.inputAge.summary(), stepAge: this.stepAge.summary(),
            missedPeriods: this.missedPeriods, unchanged: this.unchanged, late: this.late,
            clipped: this.clipped, clippedFraction: output.count ? this.clipped / output.count : null,
            riseLimited: this.riseLimited, largestChangeUnits: this.largestChange.summary(),
            incomplete: this.pending, largestGapMs: this.largestGap.summary(),
            largestDropNm40ms: this.largestDrop.summary(), largestExcessUnits: this.largestExcess.summary(),
            highestTorqueNm: this.highestTorque.summary(), timeline: this.timeline,
        }
    }
}
