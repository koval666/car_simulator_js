import { Dynamics, type Command } from '../../src/physics/dynamics'
import { dt } from '../../src/simulation/clock'
import { expiryMs, snapshotMs } from './grDetect'
import { accumulate, applyMotion, motion, type Motion } from './grEpisodes'
import { captureGrState, grStateBytes, restoreGrState, type GrState } from './grSnapshot'
import type { Impact } from '../../src/multiplayer/grSteps'

const stepMs = dt * 1000
const budget = 4
const historyMs = 2 * expiryMs

type Step = {
    command?: Command
    applied?: Impact
    planned?: Impact
    state?: GrState
    staged?: GrState
}

type Replay = {
    base: number
    cursor: number
    through: number
    impacts: (Impact | undefined)[]
    delta: Motion
}

export type RollbackMetrics = {
    runs: number
    steps: number
    maxSteps: number
    maxShiftM: number
    maxTorqueJumpNm: number
    skips: number
    elapsedMs: number
    maxCostMs: number
    p95CostMs: number
    stateBytes: number
}

export class GrRollback {
    private readonly history: Step[] = Array.from({ length: historyMs / stepMs }, () => ({}))
    private readonly target = new Dynamics()
    private readonly scratch = captureGrState(this.target)
    private readonly costs: number[] = []
    readonly metrics: RollbackMetrics = {
        runs: 0, steps: 0, maxSteps: 0, maxShiftM: 0, maxTorqueJumpNm: 0, skips: 0,
        elapsedMs: 0, maxCostMs: 0, p95CostMs: 0, stateBytes: grStateBytes(this.scratch),
    }
    private earliestMs = Infinity
    private pending = motion()
    private replay?: Replay

    constructor(private readonly index: number) {}

    private step(ms: number) {
        return this.history[(ms % historyMs) / stepMs]
    }

    record(ms: number, command: Command) {
        const step = this.step(ms)
        step.command = Object.assign(step.command ?? {}, command)
        step.applied = undefined
        step.planned = undefined
    }

    save(ms: number, car: Dynamics) {
        if (ms % snapshotMs) return
        const step = this.step(ms)
        step.state = captureGrState(car, step.state)
    }

    limitPredictionShift(impact: Impact) {
        const limit = Math.max(.05, impact.contact.closingSpeed * dt / 2)
        for (const response of impact.responses) {
            const shift = Math.hypot(response.x, response.z)
            if (shift <= limit) continue
            response.x *= limit / shift
            response.z *= limit / shift
        }
    }

    predict(impact: Impact) {
        const step = this.step(impact.ms)
        step.applied = impact
        step.planned = impact
    }

    revise(impact: Impact, sign: 1 | -1) {
        this.step(impact.ms).planned = sign > 0 ? impact : undefined
        this.earliestMs = Math.min(this.earliestMs, impact.ms)
        accumulate(this.pending, impact, this.index, sign)
    }

    applied(total: Motion) {
        if (!this.replay && this.earliestMs === Infinity) return total
        const applied = { ...total }
        for (const field of Object.keys(applied) as (keyof Motion)[]) {
            applied[field] -= this.pending[field] + (this.replay?.delta[field] ?? 0)
        }
        return applied
    }

    reset() {
        if (!this.replay && this.earliestMs === Infinity) return
        this.metrics.skips++
        for (const step of this.history) step.planned = step.applied
        this.replay = undefined
        this.earliestMs = Infinity
        this.pending = motion()
    }

    private start(ms: number) {
        const cursor = Math.floor((this.earliestMs - stepMs) / snapshotMs) * snapshotMs
        const impacts = []
        for (let time = ms; time > cursor; time -= stepMs) impacts.push(this.step(time).planned)
        restoreGrState(this.target, this.step(cursor).state!)
        this.replay = { base: cursor, cursor, through: ms, impacts, delta: this.pending }
        this.pending = motion()
        this.earliestMs = Infinity
    }

    private commit(job: Replay, car: Dynamics) {
        restoreGrState(car, captureGrState(this.target, this.scratch))
        const oldest = Math.max(job.base, job.cursor - historyMs)
        const latestSnapshot = job.cursor - job.cursor % snapshotMs
        for (let time = latestSnapshot; time > oldest; time -= snapshotMs) {
            const step = this.step(time)
            const previous = step.state
            step.state = step.staged
            step.staged = previous
        }
        for (let time = job.through; time > oldest; time -= stepMs) {
            this.step(time).applied = job.impacts[(job.through - time) / stepMs]
        }
    }

    advance(ms: number, car: Dynamics) {
        if (!this.replay && this.earliestMs === Infinity) return 0
        const before = performance.now()
        if (!this.replay) this.start(ms)
        const job = this.replay!
        const count = Math.min(budget, (ms - job.cursor) / stepMs)
        for (let i = 0; i < count; i++) {
            job.cursor += stepMs
            const step = this.step(job.cursor)
            this.target.step(dt, step.command!)
            const impact = job.cursor <= job.through ? job.impacts[(job.through - job.cursor) / stepMs] : step.applied
            if (impact) {
                const delta = motion()
                accumulate(delta, impact, this.index)
                applyMotion(this.target, job.cursor, delta, false)
            }
            if (job.cursor % snapshotMs === 0) step.staged = captureGrState(this.target, step.staged)
        }

        const stats = this.metrics
        let shift = 0
        if (job.cursor === ms) {
            shift = Math.hypot(this.target.center.x - car.center.x, this.target.center.z - car.center.z)
            const torque = Math.abs(this.target.steeringTorque.totalNm - car.steeringTorque.totalNm)
            stats.maxTorqueJumpNm = Math.max(stats.maxTorqueJumpNm, torque)
            stats.maxShiftM = Math.max(stats.maxShiftM, shift)
            stats.runs++
            this.commit(job, car)
            this.replay = undefined
        }
        const cost = performance.now() - before
        this.costs.push(cost)
        stats.steps += count
        stats.maxSteps = Math.max(stats.maxSteps, count)
        stats.elapsedMs += cost
        stats.maxCostMs = Math.max(stats.maxCostMs, cost)
        return shift
    }

    finish() {
        this.costs.sort((a, b) => a - b)
        this.metrics.p95CostMs = this.costs[Math.ceil(this.costs.length * .95) - 1] ?? 0
        this.reset()
    }
}
