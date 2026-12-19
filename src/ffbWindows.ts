import { forceHz, stepsPerSecond } from './clock'
import type { IssuedCommand, Skip, StepTiming } from './ffbMetrics'
import { chartSteps, radiusSteps } from './torqueAnalysis'
import type { SimulationSettings } from './torqueSignal'

export type CommandCenters = {
    peak: number | null
    jump: number | null
    curb: number | null
    opposite: number | null
    currentOpposite: number | null
}

type Missed = Skip & { session: number, firstStep: number, lastStep: number }
type OutputSample = {
    step: number
    dueMs: number
    atMs: number
    session: number | null
    settings: SimulationSettings | null
    outputMs: number
    outputNm: number | null
    previous?: IssuedCommand
    issued?: IssuedCommand
    skips?: Missed[]
}

export class CommandWindows {
    private readonly recent = new Array<OutputSample>(chartSteps)
    private readonly windows = new Map<number, OutputSample[]>()
    private centers: CommandCenters = { peak: null, jump: null, curb: null, opposite: null, currentOpposite: null }
    private latest?: OutputSample

    sample(timing: StepTiming,
        session: number | null,
        settings: SimulationSettings | null,
        outputMs: number,
        outputNm: number | null,
        previous?: IssuedCommand) {
        const { step, dueMs, completedMs } = timing
        const sample = { step, dueMs, atMs: completedMs, session, settings, outputMs, outputNm, previous }
        this.recent[step % chartSteps] = this.latest = sample
        for (const [center, rows] of this.windows) {
            if (step <= center + radiusSteps) rows.push(sample)
        }
    }

    capture(centers: CommandCenters) {
        const old = this.centers
        if (old.peak === centers.peak && old.jump === centers.jump && old.curb === centers.curb &&
            old.opposite === centers.opposite && old.currentOpposite === centers.currentOpposite) return

        this.centers = centers
        const selected = new Set(Object.values(centers))
        for (const center of selected) {
            if (!center || this.windows.has(center)) continue
            const rows: OutputSample[] = []
            for (let step = Math.max(1, center - radiusSteps); step <= center + radiusSteps; step++) {
                const row = this.find(step)
                if (row) rows.push(row)
            }
            this.windows.set(center, rows)
        }
        for (const center of this.windows.keys()) {
            if (!selected.has(center)) this.windows.delete(center)
        }
    }

    private find(step: number) {
        const row = this.recent[step % chartSteps]
        if (row?.step === step) return row
        for (const rows of this.windows.values()) {
            const retained = rows.find(item => item.step === step)
            if (retained) return retained
        }
    }

    issue(command: IssuedCommand) {
        if (command.step === null) return
        const row = this.find(command.step)
        if (row?.session === command.session) row.issued = command
    }

    skip(session: number, originMs: number, event: Skip) {
        const firstStep = Math.round((event.deadlineMs - originMs) * stepsPerSecond / 1000)
        const lastStep = firstStep + (event.count - 1) * stepsPerSecond / forceHz
        const missed = { ...event, session, firstStep, lastStep }
        const latest = this.latest
        if (latest?.session !== session) return

        const from = Math.max(latest.step - chartSteps + 1, Math.min(firstStep, latest.step))
        const to = Math.min(lastStep, latest.step)
        for (let step = from; step <= to; step++) {
            const row = this.recent[step % chartSteps]
            if (row?.step === step && row.session === session) (row.skips ??= []).push(missed)
        }
    }

    private window(centerStep: number | null) {
        const rows = centerStep ? this.windows.get(centerStep) ?? [] : []
        const center = rows.find(row => row.step === centerStep)
        const commands = new Set<IssuedCommand>()
        const skips = new Set<Missed>()
        const settingsBySession: Record<number, SimulationSettings> = {}
        const outputs = rows.map(({ previous, issued, skips: events, settings, ...output }) => {
            if (previous) commands.add(previous)
            if (issued) commands.add(issued)
            if (events) for (const event of events) skips.add(event)
            if (output.session !== null && settings) settingsBySession[output.session] = settings
            return output
        })
        const reason = !centerStep ? 'noEvent' : !center ? 'outsideHistory' :
            center.session === null ? 'inactive' : !rows.some(row => row.issued?.session === center.session)
                ? 'noDispatch' : null
        return {
            centerStep, session: center?.session ?? null, reason, settingsBySession,
            truncated: rows.length !== 2 * radiusSteps + 1,
            outputs, commands: Array.from(commands, command => ({ ...command })), skips: [...skips],
        }
    }

    snapshot() {
        return {
            radiusSteps, peak: this.window(this.centers.peak), jump: this.window(this.centers.jump),
            curb: this.window(this.centers.curb), opposite: this.window(this.centers.opposite),
        }
    }
}
