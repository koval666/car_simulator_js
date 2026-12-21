import { dt } from '../../src/simulation/clock'
import { chainIndices, GrChainSteps, type ChainStep } from './grChainSteps'
import { grGap, releaseGap, sameNormal, type GrContact } from './grContact'
import { confidentContact, expiryMs, predictPose, snapshotMs, sweepPair, type GrSample } from './grDetect'
import { accumulate, applyMotion, motion, offsetPose } from './grEpisodes'
import { createVirtualLink, type GrLink, type GrLinkOptions, type GrLinkStats } from './grLink'
import type { GrMode } from './grNetwork'
import { grScenarios, runGrScenario, sampleGrDriver, startGrDriver, updateGrCommand, type Frame } from './grRun'

const stepMs = dt * 1000
const pairs = [[0, 1], [0, 2], [1, 2]] as const
const recoveryMs = 100
const drivers = grScenarios.find(scenario => scenario.id === 'chain')!.drivers

export type GrChainEvent = {
    ms: number
    stepMs: number
    pair: string
    kind: 'confirm' | 'predict' | 'apply' | 'cancel' | 'match' | 'skip'
    impulse: number
    started: boolean
}

export type GrChainOwner = {
    frames: Frame[]
    ghostFlags: boolean[][]
    events: GrChainEvent[]
    duplicates: number
    maxErrorM: number
    finalErrorM: number
    maxYawErrorRad: number
    maxTorqueErrorNm: number
    maxOverlapM: number
    peakMs: number
    overlapMs: number
    overlapM: number[]
    ghostMs: number
    p95CostMs: number
    maxCostMs: number
}

export type GrChainRun = {
    options: GrLinkOptions
    mode: GrMode
    reference: Frame[]
    frames: Frame[]
    stats: GrLinkStats
    events: GrChainEvent[]
    owners: GrChainOwner[]
}

type Snapshot = { pose: GrSample, free: GrSample, stale: boolean }
type Message = { type: 'decision', steps: ChainStep[], throughMs: number } | { type: 'ghost', ms: number, active: boolean }
type Link = GrLink<Snapshot, Message>

function event(ms: number, stepMs: number, contact: GrContact, kind: GrChainEvent['kind']): GrChainEvent {
    const { a, b, normalImpulse } = contact
    return { ms, stepMs, pair: 'ABC'[a] + 'ABC'[b], kind, impulse: normalImpulse, started: contact.started }
}

function contributions(step: ChainStep) {
    return { ...step, contact: step.contacts[0] }
}

function matches(prediction: ChainStep, confirmed: ChainStep, contact: GrContact) {
    const distance = Math.abs(prediction.ms - confirmed.ms)
    return distance <= (contact.started ? expiryMs : snapshotMs)
        && prediction.contacts.some(p => p.a === contact.a && p.b === contact.b
            && p.started === contact.started && sameNormal(p, contact.nx, contact.nz))
}

function append(history: GrSample[], pose: GrSample) {
    history.push(pose)
    while (history.length > 2 && pose.ms - history[1].ms > expiryMs) history.shift()
}

class ChainHost {
    readonly events: GrChainEvent[] = []
    private readonly poses = drivers.map((): GrSample[] => [])
    private readonly free = drivers.map((): GrSample[] => [])
    private readonly stale = drivers.map(() => false)
    private readonly solver = new GrChainSteps()
    private readonly offsets = drivers.map(motion)
    private checkedMs = 0
    private ghost = false
    private stableSince = 0

    receive(i: number, snapshot: Snapshot) {
        if (snapshot.pose.ms <= (this.poses[i].at(-1)?.ms ?? -1)) return
        append(this.poses[i], snapshot.pose)
        append(this.free[i], snapshot.free)
        this.stale[i] = snapshot.stale
    }

    update(ms: number, link: Link) {
        const lost = this.poses.some((history, i) => ms - (history.at(-1)?.ms ?? 0) > expiryMs || this.stale[i])
        if (lost) this.stableSince = ms
        if (this.ghost !== lost) {
            if (!lost && (ms - this.stableSince < recoveryMs || !this.separated(ms))) return
            this.ghost = lost
            this.checkedMs = ms
            this.solver.reset()
            for (const i of chainIndices) link.sendDecision(i, { type: 'ghost', ms, active: lost })
        }
        if (this.ghost) return

        const throughMs = Math.min(...this.free.map(history => history.at(-1)?.ms ?? 0))
        if (throughMs <= this.checkedMs) return
        const steps: ChainStep[] = []
        for (let t = this.checkedMs + stepMs; t <= throughMs; t += stepMs) {
            const samples = this.free.map(history => predictPose(history, t))
            if (samples.some(sample => !sample?.reliable)) continue
            const poses = samples.map((sample, i) => offsetPose(sample!.pose, this.offsets[i]))
            const step = this.solver.resolve(poses)
            if (!step) continue
            for (const i of chainIndices) accumulate(this.offsets[i], contributions(step), i)
            for (const contact of step.contacts) this.events.push(event(ms, t, contact, 'confirm'))
            steps.push(step)
        }
        this.checkedMs = throughMs
        if (steps.length) {
            for (const i of chainIndices) link.sendDecision(i, { type: 'decision', steps, throughMs })
        }
    }

    private separated(ms: number) {
        const poses = this.poses.map(history => predictPose(history, ms))
        if (poses.some(sample => !sample?.reliable)) return false
        return pairs.every(([a, b]) => grGap(poses[a]!.pose, poses[b]!.pose) > releaseGap
            && !sweepPair(this.poses[a], this.poses[b], ms, ms + recoveryMs))
    }
}

class ChainOwner {
    readonly frames: Frame[] = []
    readonly ghostFlags: boolean[][] = []
    readonly events: GrChainEvent[] = []
    readonly costs: number[] = []
    duplicates = 0

    private readonly entry: ReturnType<typeof startGrDriver>
    private readonly history: GrSample[][]
    private readonly latest: GrSample[]
    private readonly solver = new GrChainSteps()
    private readonly offsets = drivers.map(motion)
    private readonly predictions: ChainStep[] = []
    private readonly inbox: Message[] = []
    private ghost = false
    private throughMs = -1
    private ghostMs = -1
    private readonly resyncMs = drivers.map(() => Infinity)

    constructor(private readonly index: number,
        private readonly mode: GrMode,
        grid: GrSample[]) {
        this.entry = startGrDriver(drivers[index])
        this.history = grid.map(pose => [pose])
        this.latest = [...grid]
    }

    receive(i: number, snapshot: Snapshot) {
        const history = this.history[i]
        if (snapshot.free.ms <= history.at(-1)!.ms) return
        append(history, snapshot.free)
        this.latest[i] = snapshot.pose
    }

    enqueue(message: Message) {
        this.inbox.push(message)
    }

    advance(ms: number): Snapshot {
        if (ms) {
            updateGrCommand(this.entry, ms - stepMs)
            this.entry.car.step(dt, this.entry.command)
        }

        const samples = this.history.map(history => predictPose(history, ms)!)
        const stale = samples.some((sample, i) => i !== this.index && sample.ghost)
        const contacts: GrContact[] = []
        for (const message of this.inbox) {
            if (message.type === 'ghost') {
                if (message.ms <= this.ghostMs) continue
                this.ghost = message.active
                this.ghostMs = message.ms
                this.solver.reset()
            } else {
                this.confirm(ms, message, stale || this.ghost, contacts)
            }
        }
        this.inbox.length = 0

        const blocked = stale || this.ghost
        if (blocked) this.resyncMs.fill(0)
        while (this.predictions.length && (blocked || ms - this.predictions[0].ms > expiryMs)) {
            const pending = this.predictions.shift()!
            this.record(ms, pending, 'cancel')
        }

        const poses = samples.map((sample, i) => i === this.index
            ? { ms, ...sampleGrDriver(this.entry) } : offsetPose(sample.pose, this.offsets[i]))
        if (!blocked && this.mode !== 'wait') {
            const step = this.solver.resolve(poses)
            if (step && (this.mode === 'predict' || step.contacts.every(({ a, b, started }) => {
                const age = Math.max(a === this.index ? 0 : samples[a].ageMs, b === this.index ? 0 : samples[b].ageMs)
                return !started || confidentContact(poses[a], poses[b], age)
            }))) {
                this.predictions.push(step)
                this.record(ms, step, 'predict')
                this.change(ms, step, 1)
                contacts.push(...step.contacts)
            } else if (step) {
                this.solver.reset()
            }
        }

        const pose = { ms, ...sampleGrDriver(this.entry) }
        const cars = samples.map((sample, i) => i === this.index ? pose : this.visiblePose(ms, i, sample.pose))
        this.frames.push({ ms, cars, contacts })
        this.ghostFlags.push(drivers.map(() => blocked))
        return { pose, free: offsetPose(pose, motion(), this.offsets[this.index]), stale }
    }

    private visiblePose(ms: number, i: number, free: GrSample) {
        const latest = this.latest[i]
        if (latest.ms < this.resyncMs[i]) return offsetPose(free, this.offsets[i])
        const pose = predictPose([latest], ms)!.pose
        const offset = motion()
        for (const step of this.predictions) {
            if (step.ms > latest.ms) accumulate(offset, contributions(step), i)
        }
        return offsetPose(pose, offset)
    }

    private confirm(ms: number,
        message: Extract<Message, { type: 'decision' }>,
        blocked: boolean,
        contacts: GrContact[]) {
        if (message.throughMs <= this.throughMs) {
            this.duplicates++
            return
        }
        this.throughMs = message.throughMs
        for (const step of message.steps) {
            if (blocked || ms - step.ms > expiryMs) {
                for (const { a, b, started } of step.contacts) {
                    if (!started || a !== this.index && b !== this.index) continue
                    const other = a === this.index ? b : a
                    this.resyncMs[other] = Math.min(this.resyncMs[other], step.ms)
                }
                this.record(ms, step, 'skip')
                continue
            }
            const matched = new Set<ChainStep>()
            for (const contact of step.contacts) {
                const prediction = this.predictions.find(p => matches(p, step, contact))
                if (prediction) matched.add(prediction)
                else contacts.push(contact)
                if (contact.a === this.index || contact.b === this.index) {
                    this.events.push(event(ms, step.ms, contact, prediction ? 'match' : 'apply'))
                }
            }
            for (const prediction of matched) {
                this.predictions.splice(this.predictions.indexOf(prediction), 1)
                this.change(ms, prediction, -1)
                for (const contact of prediction.contacts) {
                    if (!step.contacts.some(c => c.a === contact.a && c.b === contact.b)
                        && (contact.a === this.index || contact.b === this.index)) {
                        this.events.push(event(ms, prediction.ms, contact, 'cancel'))
                    }
                }
            }
            this.change(ms, step, 1)
        }
        while (this.predictions.length && this.predictions[0].ms <= message.throughMs) {
            const pending = this.predictions.shift()!
            if (!blocked && ms - pending.ms <= expiryMs) this.change(ms, pending, -1)
            this.record(ms, pending, 'cancel')
        }
    }

    private record(ms: number, step: ChainStep, kind: GrChainEvent['kind']) {
        for (const contact of step.contacts) {
            if (contact.a === this.index || contact.b === this.index) {
                this.events.push(event(ms, step.ms, contact, kind))
            }
        }
    }

    private change(ms: number, step: ChainStep, sign: number) {
        const delta = motion()
        accumulate(delta, contributions(step), this.index, sign)
        applyMotion(this.entry.car, ms, delta, true)
        for (const i of chainIndices) accumulate(this.offsets[i], contributions(step), i, sign)
    }
}

function measure(owner: ChainOwner, index: number, reference: Frame[]): GrChainOwner {
    const { frames, events, duplicates, costs, ghostFlags } = owner
    const result: GrChainOwner = {
        frames, events, duplicates, ghostFlags, ghostMs: 0,
        maxErrorM: 0, finalErrorM: 0, maxYawErrorRad: 0, maxTorqueErrorNm: 0,
        maxOverlapM: 0, peakMs: 0, overlapMs: 0, overlapM: [],
        p95CostMs: 0, maxCostMs: 0,
    }
    frames.forEach(({ cars, ms }, step) => {
        const own = cars[index]
        const expected = reference[step].cars[index]
        result.finalErrorM = Math.hypot(own.x - expected.x, own.z - expected.z)
        result.maxErrorM = Math.max(result.maxErrorM, result.finalErrorM)
        const yaw = own.yaw - expected.yaw
        result.maxYawErrorRad = Math.max(result.maxYawErrorRad, Math.abs(Math.atan2(Math.sin(yaw), Math.cos(yaw))))
        result.maxTorqueErrorNm = Math.max(result.maxTorqueErrorNm, Math.abs(own.torqueNm - expected.torqueNm))
        const flags = ghostFlags[step]
        if (flags.some(Boolean)) result.ghostMs += stepMs
        let overlap = 0
        for (const i of chainIndices) {
            if (i !== index && !flags[index] && !flags[i]) overlap = Math.max(overlap, -grGap(own, cars[i]))
        }
        result.overlapM.push(overlap)
        if (overlap > 0) result.overlapMs += stepMs
        if (overlap > result.maxOverlapM) {
            result.maxOverlapM = overlap
            result.peakMs = ms
        }
    })
    costs.sort((a, b) => a - b)
    result.p95CostMs = costs[Math.ceil(costs.length * .95) - 1]
    result.maxCostMs = costs.at(-1)!
    return result
}

export function runGrChain(options: GrLinkOptions, mode: GrMode = 'adaptive'): GrChainRun {
    if (options.phaseMs % stepMs !== 0 || options.phaseMs < 0 || options.phaseMs >= snapshotMs) {
        throw new Error('Фаза отправки должна совпадать с шагом физики внутри периода снимков')
    }
    const reference = runGrScenario('chain').frames
    const grid = reference[0].cars.map(car => ({ ms: 0, ...car }))
    const owners = drivers.map((_, index) => new ChainOwner(index, mode, grid))
    const host = new ChainHost()
    const frames: Frame[] = []
    const link = createVirtualLink<Snapshot, Message>(owners.length, { ...options, measureTraffic: true }, {
        hostPose: (i, snapshot) => host.receive(i, snapshot),
        remotePose: (to, from, snapshot) => owners[to].receive(from, snapshot),
        decision: (i, message) => owners[i].enqueue(message),
        claim: () => {},
    })

    try {
        for (const { ms } of reference) {
            link.advance(ms)
            host.update(ms, link)
            link.advance(ms)
            const cars = owners.map((owner, i) => {
                const begin = performance.now()
                const snapshot = owner.advance(ms)
                owner.costs.push(performance.now() - begin)
                if (ms % snapshotMs === options.phaseMs) link.sendPose(i, snapshot)
                return snapshot.pose
            })
            link.advance(ms)
            frames.push({ ms, cars, contacts: [] })
        }
        return {
            options, mode, stats: link.stats, reference, frames, events: host.events,
            owners: owners.map((owner, index) => measure(owner, index, reference)),
        }
    } finally {
        link.close()
    }
}
