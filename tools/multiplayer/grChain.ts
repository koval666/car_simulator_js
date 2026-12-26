import { dt } from '../../src/simulation/clock'
import { chainIndices, GrChainSteps, packChainSteps, unpackChainSteps, type ChainStep } from './grChainSteps'
import { GrContacts, grGap, releaseGap, sameNormal, type GrContact } from '../../src/multiplayer/grContact'
import { confidentContact, expiryMs, predictPose, snapshotMs, sweepPair, type GrSample } from './grDetect'
import { accumulate, applyMotion, motion, offsetPose, type Motion } from './grEpisodes'
import { addMotion } from './grInterval'
import { createVirtualLink, type GrLink, type GrLinkOptions, type GrLinkStats } from './grLink'
import type { GrMode } from './grNetwork'
import { grScenarios, sampleGrDriver, startGrDriver, updateGrCommand, type Frame } from './grRun'

const stepMs = dt * 1000
const pairs = [[0, 1], [0, 2], [1, 2]] as const
const recoveryMs = 100
export const maxVisibleAgeMs = 800
const drivers = grScenarios.find(scenario => scenario.id === 'chain')!.drivers
export type GrChainVariant = 'original' | 'revised'

function pairIndex(a: number, b: number) {
    return a + b - 1
}

export type GrChainEvent = {
    ms: number
    stepMs: number
    pair: string
    kind: 'confirm' | 'predict' | 'apply' | 'cancel' | 'match' | 'skip' | 'reject'
    impulse: number
    started: boolean
}

export type GrChainAction = {
    ms: number
    stepMs: number
    pairs: string[]
    kind: 'predict' | 'apply' | 'revert' | 'adjust'
    vx: number
    vz: number
    spin: number
    x: number
    z: number
}

export type GrChainOwner = {
    snapshotAgeMs: Float32Array[]
    pairGhostFlags: boolean[][]
    actions: GrChainAction[]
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
    variant: GrChainVariant
    pairGhostFlags: boolean[][]
    options: GrLinkOptions
    mode: GrMode
    reference: Frame[]
    frames: Frame[]
    stats: GrLinkStats
    events: GrChainEvent[]
    owners: GrChainOwner[]
}

type Snapshot = { pose: GrSample, free: GrSample, stale: boolean | number, pendingMs?: number, resetMs?: number }
type VisibleMotion = { pose: GrSample, throughMs: number }
type Message = { type: 'decision', steps: ChainStep[] | number[], throughMs: number } | { type: 'ghost', ms: number, flags: boolean[] }
type Link = GrLink<Snapshot | number[], Message>

function packSnapshot({ pose, free, stale, pendingMs, resetMs }: Snapshot) {
    return [pose.ms, Number(stale), pose.x, pose.z, pose.yaw, pose.vx, pose.vz, pose.yawRate,
        pose.torqueNm, free.x, free.z, free.yaw, free.vx, free.vz, free.yawRate, pendingMs ?? -1, resetMs ?? 0]
}

function unpackSnapshot(packet: Snapshot | number[]): Snapshot {
    if (!Array.isArray(packet)) return packet
    const [ms, stale, x, z, yaw, vx, vz, yawRate, torqueNm] = packet
    const pose = { ms, x, z, yaw, vx, vz, yawRate, torqueNm, speed: Math.hypot(vx, vz), steering: 0, brake: 0 }
    const free = {
        ...pose, x: packet[9], z: packet[10], yaw: packet[11], vx: packet[12], vz: packet[13],
        speed: Math.hypot(packet[12], packet[13]), yawRate: packet[14],
    }
    return { pose, free, stale, pendingMs: packet[15], resetMs: packet[16] }
}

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
    private readonly resetMs = drivers.map(() => 0)
    readonly events: GrChainEvent[] = []
    readonly pairGhostFlags: boolean[][] = []
    private readonly poses = drivers.map((): GrSample[] => [])
    private readonly free = drivers.map((): GrSample[] => [])
    private readonly stale = drivers.map(() => 0)
    private readonly solver = new GrChainSteps()
    private readonly offsets = drivers.map(motion)
    private readonly stableSince = pairs.map(() => 0)
    private readonly historyFrom = drivers.map(() => 0)
    private readonly resumeMs = pairs.map(() => 0)
    private flags = pairs.map(() => false)
    private checkedMs = 0
    private sentMs = 0
    private claimMs = -1

    constructor(private readonly revised: boolean, private readonly grid: GrSample[]) {}

    receive(i: number, snapshot: Snapshot) {
        if (snapshot.pose.ms <= (this.poses[i].at(-1)?.ms ?? -1)) return
        if (snapshot.resetMs && snapshot.resetMs > this.resetMs[i]) {
            this.resetMs[i] = snapshot.resetMs
            this.historyFrom[i] = snapshot.pose.ms
            this.free[i].length = 0
            this.offsets[i] = motion()
        }
        append(this.poses[i], snapshot.pose)
        append(this.free[i], snapshot.free)
        this.stale[i] = Number(snapshot.stale)
        if (snapshot.pendingMs && snapshot.pendingMs > this.sentMs) {
            this.claimMs = this.claimMs > this.sentMs ? Math.min(this.claimMs, snapshot.pendingMs) : snapshot.pendingMs
        }
    }

    update(ms: number, link: Link) {
        this.updateGhosts(ms, link)
        this.pairGhostFlags.push(this.flags)
        if (this.flags.every(Boolean)) return

        let throughMs = ms
        for (const [i, [a, b]] of pairs.entries()) {
            if (this.flags[i]) continue
            throughMs = Math.min(throughMs, this.free[a].at(-1)?.ms ?? 0, this.free[b].at(-1)?.ms ?? 0)
        }
        if (throughMs <= this.checkedMs) return
        const steps: ChainStep[] = []
        for (let t = this.checkedMs + stepMs; t <= throughMs; t += stepMs) {
            const samples = this.free.map(history => predictPose(history, t))
            if (!this.revised && samples.some(sample => !sample?.reliable)) continue
            const poses = samples.map((sample, i) => offsetPose(sample?.pose ?? this.grid[i], this.offsets[i]))
            const step = this.solver.resolve(t, poses, (a, b) => {
                const index = pairIndex(a, b)
                return !this.flags[index] && t >= this.resumeMs[index] && !!samples[a]?.reliable && !!samples[b]?.reliable
            })
            if (!step) continue
            for (const i of chainIndices) accumulate(this.offsets[i], contributions(step), i)
            for (const contact of step.contacts) this.events.push(event(ms, t, contact, 'confirm'))
            steps.push(step)
        }
        this.checkedMs = throughMs
        if (!steps.length && (this.claimMs <= this.sentMs || throughMs < this.claimMs + snapshotMs)) return
        this.sentMs = throughMs
        const message: Message = { type: 'decision', steps: this.revised ? packChainSteps(steps) : steps, throughMs }
        for (const i of chainIndices) link.sendDecision(i, message, this.revised ? 8 : undefined)
    }

    private updateGhosts(ms: number, link: Link) {
        const missing = this.poses.map(history => ms - (history.at(-1)?.ms ?? 0) > expiryMs)
        const lost = missing.some(Boolean) || this.stale.some(Boolean)
        if (!lost && !this.flags.some(Boolean)) return
        const flags = pairs.map(([a, b], i) => {
            const blocked = this.revised
                ? missing[a] || missing[b] || !!(this.stale[a] & 1 << b) || !!(this.stale[b] & 1 << a)
                : lost
            if (blocked) this.stableSince[i] = ms
            if (blocked || !this.flags[i]) return blocked
            const start = Math.max(this.stableSince[i], this.historyFrom[a], this.historyFrom[b])
            const latest = Math.min(this.poses[a].at(-1)?.ms ?? 0, this.poses[b].at(-1)?.ms ?? 0)
            if ((this.revised ? latest : ms) - start < recoveryMs) return true
            if (this.revised) {
                const first = this.recoveryPose(a, latest)
                const second = this.recoveryPose(b, latest)
                if (!first || !second || grGap(first, second) <= releaseGap) return true
            }
            return !this.separated(a, b, ms)
        })
        if (!this.revised) flags.fill(flags.some(Boolean))
        if (flags.every((active, i) => active === this.flags[i])) return
        for (const [i, active] of flags.entries()) {
            if (!active && this.flags[i]) this.resumeMs[i] = ms
        }
        this.flags = flags
        if (!this.revised || flags.every(Boolean)) {
            this.checkedMs = ms
            this.solver.reset()
        }
        for (const i of chainIndices) link.sendDecision(i, { type: 'ghost', ms, flags }, this.revised ? 8 : undefined)
    }

    private recoveryPose(index: number, ms: number) {
        const history = this.poses[index]
        for (let i = history.length - 1; i >= 0; i--) {
            const pose = history[i]
            if (pose.ms === ms) return pose
            if (pose.ms > ms) continue
            if (!history[i + 1] || history[i + 1].ms - pose.ms > recoveryMs) return
            return predictPose(history, ms)?.pose
        }
    }

    private separated(a: number, b: number, ms: number) {
        if (this.revised && (!predictPose(this.poses[a], ms + recoveryMs)?.reliable
            || !predictPose(this.poses[b], ms + recoveryMs)?.reliable)) return false
        const first = predictPose(this.poses[a], ms)
        const second = predictPose(this.poses[b], ms)
        return first?.reliable && second?.reliable && grGap(first.pose, second.pose) > releaseGap
            && !sweepPair(this.poses[a], this.poses[b], ms, ms + recoveryMs)
    }
}

class ChainOwner {
    readonly snapshotAgeMs: Float32Array[]
    private readonly resetMs = drivers.map(() => 0)
    private waiting = 0
    readonly pairGhostFlags: boolean[][] = []
    readonly actions: GrChainAction[] = []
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
    private flags = pairs.map(() => false)
    private readonly pendingMotion = motion()
    private readonly pendingPairs = new Set<string>()
    private pendingMs = 0
    private throughMs = -1
    private ghostMs = -1
    private readonly resyncMs = drivers.map(() => Infinity)
    private readonly visibleMotion: (VisibleMotion | undefined)[] = []

    constructor(private readonly index: number,
        private readonly mode: GrMode,
        grid: GrSample[],
        private readonly revised: boolean,
        private readonly timeoutMs: number,
        frameCount: number) {

        this.entry = startGrDriver(drivers[index])
        this.snapshotAgeMs = drivers.map(() => new Float32Array(frameCount))
        this.history = grid.map(pose => [pose])
        this.latest = [...grid]
    }

    receive(i: number, snapshot: Snapshot) {
        const history = this.history[i]
        if (snapshot.free.ms <= history.at(-1)!.ms) return
        if (snapshot.resetMs && snapshot.resetMs > this.resetMs[i]) {
            this.resetMs[i] = snapshot.resetMs
            this.offsets[i] = motion()
            for (const pending of this.predictions) {
                if (pending.ms > snapshot.resetMs) accumulate(this.offsets[i], contributions(pending), i)
            }
            history.length = 0
        }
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
        let stale = 0
        for (const i of chainIndices) {
            if (i === this.index) continue
            this.snapshotAgeMs[i][this.frames.length] = Math.min(65535, samples[i].ageMs)
            if (samples[i].ageMs > this.timeoutMs) stale |= 1 << i
            else if (this.revised && samples[i].ghost) {
                samples[i].pose = predictPose([samples[i].pose], ms)!.pose
            }
        }
        if (this.revised) this.waiting |= stale
        const blocked = (a: number, b: number) => this.flags[pairIndex(a, b)]
            || (this.revised ? !!((stale | this.waiting) & (1 << a | 1 << b)) : !!stale)
        const contacts: GrContact[] = []
        for (const message of this.inbox) {
            if (message.type === 'ghost') {
                if (message.ms <= this.ghostMs) continue
                for (const i of chainIndices) {
                    const pair = pairIndex(i, this.index)
                    if (i !== this.index && this.flags[pair] && !message.flags[pair]) this.waiting &= ~(1 << i)
                }
                this.flags = message.flags
                this.ghostMs = message.ms
                if (!this.revised) this.solver.reset()
            } else {
                this.confirm(ms, message, blocked, contacts)
            }
        }
        this.inbox.length = 0

        const flags = pairs.map(([a, b]) => blocked(a, b))
        const ghosts = drivers.map((_, i) => i === this.index ? !this.revised && flags.every(Boolean) : blocked(i, this.index))
        for (let pair = 0; pair < flags.length; pair++) {
            if (!flags[pair] || this.pairGhostFlags.at(-1)?.[pair]) continue
            const [a, b] = pairs[pair]
            this.resyncMs[a] = 0
            this.resyncMs[b] = 0
        }
        if (this.revised && this.pendingPairs.size) {
            if (pairs.some(([a, b], i) => flags[i] && this.pendingPairs.has('ABC'[a] + 'ABC'[b]))) {
                this.pendingPairs.clear()
                Object.assign(this.pendingMotion, motion())
                this.resetMotion(ms)
            } else this.adjust(ms)
        }
        for (let i = 0; i < this.predictions.length;) {
            const pending = this.predictions[i]
            if (!pending.contacts.some(c => blocked(c.a, c.b)) && (this.revised || ms - pending.ms <= expiryMs)) {
                i++
                continue
            }
            this.predictions.splice(i, 1)
            this.cancel(ms, pending)
        }

        const poses = samples.map((sample, i) => i === this.index
            ? { ms, ...sampleGrDriver(this.entry) } : offsetPose(sample.pose, this.offsets[i]))
        if (!flags.every(Boolean) && this.mode !== 'wait') {
            const step = this.solver.resolve(ms, poses, (a, b) => !blocked(a, b))
            if (step && (this.mode === 'predict' || step.contacts.every(({ a, b, started }) => {
                const age = Math.max(a === this.index ? 0 : samples[a].ageMs, b === this.index ? 0 : samples[b].ageMs)
                return !started || confidentContact(poses[a], poses[b], age)
            }))) {
                this.predictions.push(step)
                this.record(ms, step, 'predict')
                this.change(ms, step, 'predict')
                contacts.push(...step.contacts)
            } else if (step) {
                this.solver.reset()
            }
        }

        const pose = { ms, ...sampleGrDriver(this.entry) }
        const cars = samples.map((sample, i) => i === this.index ? pose : this.visiblePose(ms, i, sample.pose))
        this.frames.push({ ms, cars, contacts })
        this.ghostFlags.push(ghosts)
        this.pairGhostFlags.push(flags)
        const snapshot: Snapshot = { pose, free: offsetPose(pose, motion(), this.offsets[this.index]), stale: this.revised ? stale : !!stale }
        if (this.revised) {
            for (const i of chainIndices) {
                if (i !== this.index && !this.flags[pairIndex(i, this.index)]) stale |= this.waiting & 1 << i
            }
            snapshot.stale = stale
            snapshot.pendingMs = this.predictions[0]?.ms
            snapshot.resetMs = this.resetMs[this.index]
        }
        return snapshot
    }

    private resetMotion(ms: number) {
        this.offsets[this.index] = motion()
        this.resetMs[this.index] = ms
    }

    private cancel(ms: number, pending: ChainStep) {
        if (this.revised) {
            for (const i of chainIndices) {
                if (!pending.contacts.some(c => c.a === i || c.b === i)) continue
                if (i === this.index) this.resetMotion(ms)
                else if (pending.ms > this.resetMs[i]) {
                    this.continueVisibleMotion(i, pending.ms + snapshotMs)
                    accumulate(this.offsets[i], contributions(pending), i, -1)
                }
            }
        }
        this.record(ms, pending, 'cancel')
    }

    private continueVisibleMotion(i: number, throughMs: number) {
        if (this.latest[i].ms >= throughMs) return
        const previous = this.frames.at(-1)
        if (!previous || previous.ms >= this.latest[i].ms + maxVisibleAgeMs) return
        this.visibleMotion[i] = { pose: { ...previous.cars[i], ms: previous.ms }, throughMs }
    }

    private visiblePose(ms: number, i: number, free: GrSample) {
        const latest = this.latest[i]
        if (latest.ms < this.resyncMs[i]) return offsetPose(free, this.offsets[i])
        const continuation = this.visibleMotion[i]
        const start = continuation && latest.ms < continuation.throughMs ? continuation.pose : latest
        const until = this.revised ? Math.min(ms, latest.ms + maxVisibleAgeMs) : ms
        let pose = predictPose([start], until)!.pose
        while (this.revised && pose.ms < until) pose = predictPose([pose], until)!.pose
        const offset = motion()
        for (const step of this.predictions) {
            if (step.ms > start.ms) accumulate(offset, contributions(step), i)
        }
        return offsetPose(pose, offset)
    }

    private confirm(ms: number,
        message: Extract<Message, { type: 'decision' }>,
        blocked: (a: number, b: number) => boolean,
        contacts: GrContact[]) {
        if (message.throughMs <= this.throughMs) {
            this.duplicates++
            return
        }
        this.throughMs = message.throughMs
        const steps = this.revised ? unpackChainSteps(message.steps as number[]) : message.steps as ChainStep[]
        for (const step of steps) {
            const unavailable = step.contacts.some(c => blocked(c.a, c.b))
            if (unavailable || ms - step.ms > expiryMs) {
                if (this.revised && !unavailable) {
                    const pending = this.predictions.findIndex(p => step.contacts.some(c => matches(p, step, c)))
                    if (pending >= 0) this.defer(this.predictions.splice(pending, 1)[0], -1)
                    this.defer(step, 1)
                }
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
                this.change(ms, prediction, 'revert')
                for (const contact of prediction.contacts) {
                    if (!step.contacts.some(c => c.a === contact.a && c.b === contact.b)
                        && (contact.a === this.index || contact.b === this.index)) {
                        this.events.push(event(ms, prediction.ms, contact, 'cancel'))
                    }
                }
            }
            this.change(ms, step, 'apply')
        }
        while (this.predictions.length && this.predictions[0].ms <= message.throughMs) {
            const pending = this.predictions.shift()!
            const unavailable = pending.contacts.some(c => blocked(c.a, c.b))
            if (unavailable) {
                this.cancel(ms, pending)
                continue
            }
            if (this.revised) this.defer(pending, -1)
            else if (ms - pending.ms <= expiryMs) this.change(ms, pending, 'revert')
            this.record(ms, pending, this.revised ? 'reject' : 'cancel')
        }
    }

    private record(ms: number, step: ChainStep, kind: GrChainEvent['kind']) {
        for (const contact of step.contacts) {
            if (contact.a === this.index || contact.b === this.index) {
                this.events.push(event(ms, step.ms, contact, kind))
            }
        }
    }

    private defer(step: ChainStep, sign: number) {
        for (const i of chainIndices) {
            accumulate(i === this.index ? this.pendingMotion : this.offsets[i], contributions(step), i, sign)
        }
        for (const { a, b } of step.contacts) {
            if (a !== this.index && b !== this.index) continue
            this.pendingPairs.add('ABC'[a] + 'ABC'[b])
            this.pendingMs = step.ms
        }
    }

    private adjust(ms: number) {
        if (!this.pendingPairs.size) return
        const remaining = this.pendingMotion
        const seconds = ms / 1000
        const dx = remaining.x + remaining.vx * seconds
        const dz = remaining.z + remaining.vz * seconds
        const scale = Math.min(1, .0005 / Math.hypot(dx, dz), .001 / Math.hypot(remaining.vx, remaining.vz))
        const delta = motion()
        for (const key of Object.keys(delta) as (keyof Motion)[]) {
            delta[key] = remaining[key] * scale
            remaining[key] -= delta[key]
        }
        applyMotion(this.entry.car, ms, delta, true)
        addMotion(this.offsets[this.index], delta)
        this.actions.push({
            ms, stepMs: this.pendingMs, pairs: [...this.pendingPairs], kind: 'adjust',
            vx: delta.vx, vz: delta.vz, spin: delta.spin, x: dx * scale, z: dz * scale,
        })
        if (scale === 1) this.pendingPairs.clear()
    }

    private change(ms: number, step: ChainStep, kind: GrChainAction['kind']) {
        const sign = kind === 'revert' ? -1 : 1
        if (this.revised && sign > 0) {
            for (const { a, b } of step.contacts) {
                if (this.resyncMs[a] === 0) this.resyncMs[a] = Infinity
                if (this.resyncMs[b] === 0) this.resyncMs[b] = Infinity
            }
        }
        const delta = motion()
        accumulate(delta, contributions(step), this.index, sign)
        applyMotion(this.entry.car, ms, delta, true)
        const affected = step.contacts.filter(c => c.a === this.index || c.b === this.index)
        if (affected.length) {
            const { vx, vz, spin } = delta
            this.actions.push({
                ms, stepMs: step.ms, kind, pairs: affected.map(c => 'ABC'[c.a] + 'ABC'[c.b]),
                vx, vz, spin, x: delta.x + vx * ms / 1000, z: delta.z + vz * ms / 1000,
            })
        }
        for (const i of chainIndices) accumulate(this.offsets[i], contributions(step), i, sign)
    }
}

function measure(owner: ChainOwner, index: number, reference: Frame[]): GrChainOwner {
    const { frames, events, duplicates, costs, ghostFlags } = owner
    const result: GrChainOwner = {
        snapshotAgeMs: owner.snapshotAgeMs,
        frames, events, duplicates, ghostFlags, ghostMs: 0, actions: owner.actions, pairGhostFlags: owner.pairGhostFlags,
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

function localReference(durationMs: number) {
    const entries = drivers.map(startGrDriver)
    const cars = entries.map(entry => entry.car)
    const solver = new GrContacts()
    const frames: Frame[] = [{ ms: 0, cars: entries.map(sampleGrDriver), contacts: [] }]
    for (let ms = stepMs; ms <= durationMs; ms += stepMs) {
        for (const entry of entries) {
            updateGrCommand(entry, ms - stepMs)
            entry.car.step(dt, entry.command)
        }
        const contacts = solver.solve(cars)
        frames.push({ ms, cars: entries.map(sampleGrDriver), contacts })
    }
    return frames
}

export function runGrChain(options: GrLinkOptions,
    mode: GrMode = 'adaptive',
    durationMs = 10000,
    variant: GrChainVariant = 'revised'): GrChainRun {
    if (options.phaseMs % stepMs !== 0 || options.phaseMs < 0 || options.phaseMs >= snapshotMs) {
        throw new Error('Фаза отправки должна совпадать с шагом физики внутри периода снимков')
    }
    const reference = localReference(durationMs)
    const grid = reference[0].cars.map(car => ({ ms: 0, ...car }))
    const revised = variant === 'revised'
    const timeoutMs = revised ? expiryMs + options.delayMs : expiryMs
    const owners = drivers.map((_, index) => new ChainOwner(index, mode, grid, revised, timeoutMs, reference.length))
    const host = new ChainHost(revised, grid)
    const frames: Frame[] = []
    const link = createVirtualLink<Snapshot | number[], Message>(owners.length, { ...options, measureTraffic: true }, {
        hostPose: (i, snapshot) => host.receive(i, unpackSnapshot(snapshot)),
        remotePose: (to, from, snapshot) => owners[to].receive(from, unpackSnapshot(snapshot)),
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
                if (ms % snapshotMs === options.phaseMs) link.sendPose(i, revised ? packSnapshot(snapshot) : snapshot)
                return snapshot.pose
            })
            link.advance(ms)
            frames.push({ ms, cars, contacts: [] })
        }
        return {
            options, mode, stats: link.stats, reference, frames, events: host.events, variant,
            pairGhostFlags: host.pairGhostFlags,
            owners: owners.map((owner, index) => measure(owner, index, reference)),
        }
    } finally {
        link.close()
    }
}
