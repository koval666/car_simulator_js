import { dt } from '../../src/simulation/clock'
import { addMotion, summarizeHits, type GrInterval, type IntervalDecision, type IntervalMetrics } from './grInterval'
import { GrOpponent, type OpponentMetrics } from './grOpponent'
import { GrRollback, type RollbackMetrics } from './grRollback'
import { GrPair, GrStable } from './grStable'
import { GrSmoothing, type SmoothedView } from './grSmoothing'
import { GrTrajectory, type TrajectoryMetrics } from './grTrajectory'
import { releaseGap, sameNormal, type GrContact } from '../../src/multiplayer/grContact'
import { accumulate, applyMotion, motion, offsetPose, recordHit, type GrEpisode, type GrEvent, type GrHit, type Motion } from './grEpisodes'
import { GrSteps, shiftedPose, type Impact } from '../../src/multiplayer/grSteps'
import { confidentContact, expiryMs, grGap, predictPose, snapshotMs, sweepPair, type GrSample } from './grDetect'
import { createVirtualLink, openRtcLink, type GrLink, type GrLinkEvents, type GrLinkOptions, type GrLinkStats } from './grLink'
import { grScenarios, runGrScenario, sampleGrDriver, startGrDriver, updateGrCommand, type Frame } from './grRun'

export type { GrEpisode, GrEvent } from './grEpisodes'
export type GrScope = 'first' | 'episodes' | 'trajectory' | 'rollback' | 'opponent' | 'interval' | 'stable' | 'pair' | 'smooth'
export type GrMode = 'predict' | 'adaptive' | 'wait'

const stepMs = dt * 1000
const durationMs = 3000
const recoveryMs = 100
const claimWindowMs = 100

type PairSnapshot = {
    pose: GrSample
    free: GrSample
    stale: boolean
}
type Snapshot = PairSnapshot | PairSnapshot & {
    motion: Motion
    throughMs: number
    predictedMs: number
}
type PredictedEpisode = { startMs: number, afterMs: number, releaseMs?: number }
type Prediction = Impact & { episode: PredictedEpisode }
type Decision = { type: 'decision', throughMs: number, hits: GrHit[], rejected: boolean }
type Confirmation = Decision | IntervalDecision
type Message =
    | { type: 'claim', pose: GrSample }
    | Confirmation
    | { type: 'ghost', flags: boolean[], ms: number }

type Link = GrLink<Snapshot, Message>

type ViewMetrics = {
    maxOverlapM: number
    peakMs: number | null
    overlapMs: number
    maxCorrectionM: number
    maxCorrectionMs: number | null
    maxContactOffsetM: number
    maxContactOffsetMs: number | null
    falseShiftM: number
}

type StabilityMetrics = {
    shiftM: number[]
    depthM: number[]
    maxDepthM: number
    maxOwnerShiftM: number
    maxTorqueStepNm: number
    sharpShifts: number
    sharpTorqueSteps: number
}

type OwnerResult = {
    stability?: StabilityMetrics
    smoothing: { baseline: SmoothedView, predicted: SmoothedView }
    interval?: IntervalMetrics
    timing?: { ticks: number, elapsedMs: number, p95CostMs: number, maxCostMs: number }
    trajectory?: TrajectoryMetrics
    rollback?: RollbackMetrics
    opponent?: OpponentMetrics
    events: GrEvent[]
    duplicates: number
    frames: Frame[]
    baselineFrames: Frame[]
    baseline: ViewMetrics
    predicted: ViewMetrics
    ghostFlags: boolean[][]
    claimMs: number | null
    reactionMs: number | null
    decisionMs: number | null
    gapM: number | null
    maxOverlapM: number
    ghostMs: number
    correctionM: number
    correctionMs: number
    finalErrorM: number
    maxErrorM: number
    maxYawErrorRad: number
    maxTorqueErrorNm: number
    status: string
}

export type GrNetworkRun = {
    scope: GrScope
    episodes: GrEpisode[]
    id: string
    mode: GrMode
    options: GrLinkOptions
    stats: GrLinkStats
    frames: Frame[]
    reference: Frame[]
    referenceMs: number | null
    owners: OwnerResult[]
    hostMs: number | null
    contactMs: number | null
    hostStatus: string
}

function usesPair(scope: GrScope) {
    return scope === 'pair' || scope === 'smooth'
}

function usesIntervals(scope: GrScope) {
    return scope === 'interval' || scope === 'stable' || usesPair(scope)
}

function addLatest(history: GrSample[], pose: GrSample) {
    if (history.length && history.at(-1)!.ms >= pose.ms) return
    history.push(pose)
}

class Host {
    readonly episodes: GrEpisode[] = []
    private readonly steps = new GrSteps()
    private offsets = [motion(), motion()]
    private readonly samples: GrSample[][] = [[], []]
    private readonly poses: GrSample[][] = [[], []]
    private readonly stale = [false, false]
    private readonly flags = [false, false]
    private readonly stableSince = [0, 0]
    private checkedMs = -stepMs
    private claimMs?: number
    private resumeMs = 0
    hostMs: number | null = null
    contactMs: number | null = null
    status = 'Нет контакта'

    constructor(private readonly scope: GrScope) {}

    private get closed() {
        return this.scope === 'first' && this.hostMs !== null
    }

    receive(owner: number, snapshot: Snapshot) {
        if ((this.poses[owner].at(-1)?.ms ?? -1) >= snapshot.pose.ms) return
        addLatest(this.poses[owner], snapshot.pose)
        this.stale[owner] = snapshot.stale
        addLatest(this.samples[owner], snapshot.free)
    }

    claim(owner: number, pose: GrSample) {
        if (this.closed || this.flags.some(Boolean) || pose.ms < this.resumeMs) return
        if (pose.ms <= (this.episodes.at(-1)?.endMs ?? -1)) return
        this.claimMs = Math.min(this.claimMs ?? Infinity, pose.ms)
        addLatest(this.samples[owner], pose)
    }

    update(ms: number, link: Link) {
        this.updateGhosts(ms, link)
        if (this.closed || this.flags.some(Boolean)) return
        const [a, b] = this.samples
        if (!a.length || !b.length) return
        const from = Math.max(this.checkedMs + stepMs, a[0].ms, b[0].ms, this.resumeMs)
        const to = Math.min(a.at(-1)!.ms, b.at(-1)!.ms)
        if (to < from) return
        this.checkedMs = to
        const hits: GrHit[] = []
        for (let time = Math.max(from, ms - expiryMs); time <= to; time += stepMs) {
            const first = predictPose(a, time)
            const second = predictPose(b, time)
            if (!first?.reliable || !second?.reliable) continue
            const x = offsetPose(first.pose, this.offsets[0])
            const y = offsetPose(second.pose, this.offsets[1])
            if (grGap(x, y) > releaseGap) {
                if (this.episodes.length) this.steps.reset()
                continue
            }
            const impact = this.steps.resolve(x, y)
            if (!impact) continue
            hits.push(recordHit(this.episodes, ms, impact))
            if (this.scope === 'first') break
            for (const i of [0, 1]) accumulate(this.offsets[i], impact, i)
        }

        const rejected = !hits.length && this.claimMs !== undefined && to >= this.claimMs + claimWindowMs
        if (hits.length || rejected) {
            this.hostMs ??= ms
            this.contactMs ??= hits[0]?.ms ?? null
            if (hits.length) this.status = 'Контакт подтверждён'
            else this.status = this.episodes.length ? 'Последняя заявка отклонена' : 'Заявка отклонена'
            this.claimMs = undefined
        } else {
            const last = this.episodes.at(-1)
            if (!last || from - last.endMs > expiryMs) return
        }
        const decision: Confirmation = usesIntervals(this.scope)
            ? { type: 'interval', throughMs: to, intervals: summarizeHits(hits), rejected }
            : { type: 'decision', throughMs: to, hits, rejected }
        for (const i of [0, 1]) link.sendDecision(i, decision)
    }

    private canResume(ms: number) {
        const [a, b] = this.poses
        const first = predictPose(a, ms)
        const second = predictPose(b, ms)
        if (!first?.reliable || !second?.reliable || grGap(first.pose, second.pose) <= releaseGap) return false
        return !sweepPair(a, b, ms, ms + recoveryMs)
    }

    private updateGhosts(ms: number, link: Link) {
        let changed = false
        for (const i of [0, 1]) {
            const lastMs = this.poses[i].at(-1)?.ms ?? 0
            const stale = ms - lastMs > expiryMs || this.stale[i]
            if (stale) this.stableSince[i] = ms
            if (this.flags[i] === stale) continue
            if (!stale) {
                if (ms - this.stableSince[i] < recoveryMs || !this.canResume(ms)) continue
                this.resumeMs = ms
            }
            this.flags[i] = stale
            changed = true
        }
        if (!changed) return
        for (const i of [0, 1]) link.sendDecision(i, { type: 'ghost', flags: this.flags, ms })
        if (this.flags.some(Boolean)) {
            this.steps.reset()
            this.offsets = [motion(), motion()]
            this.claimMs = undefined
            if (!this.closed) this.status = 'Контакты отключались'
        }
    }
}

function matchesStart({ episode, contact }: Prediction, first: GrInterval, pair?: GrPair) {
    if (episode.afterMs >= first.ms || episode.releaseMs !== undefined && first.ms >= episode.releaseMs) return false
    const age = Math.abs(episode.startMs - first.ms)
    if (!pair) return age <= claimWindowMs
    return age <= expiryMs && sameNormal(contact, first.contact.nx, first.contact.nz)
}

function passed(impact: GrInterval, a: GrSample, b: GrSample) {
    const { nx, nz } = impact.contact
    return grGap(a, b) > releaseGap || (b.x - a.x) * nx + (b.z - a.z) * nz < 0
}

function viewMetrics(): ViewMetrics {
    return {
        maxOverlapM: 0, peakMs: null, overlapMs: 0, maxCorrectionM: 0, maxCorrectionMs: null,
        maxContactOffsetM: 0, maxContactOffsetMs: null, falseShiftM: 0,
    }
}

function measureContactOffset(view: ViewMetrics | SmoothedView,
    visible: Frame['cars'][number],
    contact: GrSample) {
    const shift = Math.hypot(visible.x - contact.x, visible.z - contact.z)
    if (shift > view.maxContactOffsetM) {
        view.maxContactOffsetM = shift
        view.maxContactOffsetMs = contact.ms
    }
}

function measureCorrection(view: ViewMetrics, current: GrSample, expected: GrSample) {
    const shift = Math.hypot(current.x - expected.x, current.z - expected.z)
    if (shift > view.maxCorrectionM) {
        view.maxCorrectionM = shift
        view.maxCorrectionMs = current.ms
    }
}

class Owner {
    private readonly baselineSmoothing = new GrSmoothing()
    private readonly predictedSmoothing = new GrSmoothing()
    readonly result: OwnerResult = {
        smoothing: { baseline: this.baselineSmoothing.view, predicted: this.predictedSmoothing.view },
        frames: [], baselineFrames: [], baseline: viewMetrics(), predicted: viewMetrics(),
        events: [], duplicates: 0, ghostFlags: [], claimMs: null, reactionMs: null, decisionMs: null,
        gapM: null, maxOverlapM: 0, ghostMs: 0, correctionM: 0, correctionMs: 0,
        finalErrorM: 0, maxErrorM: 0, maxYawErrorRad: 0, maxTorqueErrorNm: 0,
        status: 'Нет отклика',
    }
    private trajectory?: GrTrajectory
    readonly rollback?: GrRollback
    private readonly opponent?: GrOpponent
    private readonly stable?: GrStable
    private readonly pair?: GrPair
    private readonly remote: GrSample[] = []
    private readonly steps = new GrSteps()
    private readonly pending: Confirmation[] = []
    private readonly predictions: Prediction[] = []
    private latest?: Snapshot
    private offsets = [motion(), motion()]
    private throughMs = -1
    private acceptedEpisode = 0
    private lastImpact?: GrInterval | Impact
    private expected?: { baseline: GrSample, predicted: GrSample }
    private flags = [false, false]
    private validFrom = 0
    private resetMs = 0
    private releasedMs = -1
    private predictedEpisode?: PredictedEpisode
    private needsClearance = true
    private localRecoveryMs = 0
    private claimed = false
    private closed = false

    constructor(private readonly index: number,
        private readonly entry: ReturnType<typeof startGrDriver>,
        private readonly mode: GrMode,
        private readonly grid: GrSample,
        private readonly scope: GrScope,
        measureTraffic: boolean) {
        if (measureTraffic) {
            this.result.stability = {
                shiftM: [], depthM: [], maxDepthM: 0, maxOwnerShiftM: 0,
                maxTorqueStepNm: 0, sharpShifts: 0, sharpTorqueSteps: 0,
            }
        }
        if (usesIntervals(scope)) {
            this.result.interval = { packets: 0, intervals: 0, starts: 0, applied: 0, corrected: 0, skipped: 0 }
        }
        if (usesPair(scope)) this.pair = new GrPair()
        if (scope === 'stable' || this.pair) this.stable = new GrStable(1 - index)
        if (scope === 'trajectory') this.trajectory = new GrTrajectory(index, entry.driver)
        if (scope === 'rollback') {
            this.rollback = new GrRollback(index)
            this.result.rollback = this.rollback.metrics
        }
        if (scope === 'opponent') {
            this.opponent = new GrOpponent()
            this.result.opponent = this.opponent.metrics
        }
    }

    receivePose(snapshot: Snapshot) {
        if (this.latest && snapshot.pose.ms <= this.latest.pose.ms) return
        this.latest = snapshot
        this.stable?.receiveSnapshot(snapshot.pose.ms)
        this.pair?.clearConfirmation()
        this.remote.push(snapshot.pose)
    }

    receive(message: Message) {
        if (message.type === 'ghost') {
            this.flags = message.flags
            this.validFrom = Math.max(this.validFrom, message.ms)
            if (!message.flags.some(Boolean)) return
            if (this.claimed && !this.closed) {
                this.closed = this.scope === 'first'
                this.result.status = 'Связь потеряна после заявки'
            }
            this.trajectory = undefined
            this.rollback?.reset()
            this.stable?.reset()
            this.pair?.reset()
            this.resetMs = message.ms
            this.claimed = false
            this.lastImpact = undefined
            this.predictedEpisode = undefined
            this.predictions.length = 0
            this.offsets = [motion(), motion()]
            this.steps.reset()
        } else if (message.type === 'decision' || message.type === 'interval') {
            if (message.throughMs <= (this.pending.at(-1)?.throughMs ?? this.throughMs)) {
                this.result.duplicates++
                return
            }
            this.pending.push(message)
        }
    }

    advance(ms: number) {
        if (ms > 0) {
            updateGrCommand(this.entry, ms - stepMs)
            this.entry.car.step(dt, this.entry.command)
        }
        this.rollback?.record(ms, this.entry.command)
        return { ms, ...sampleGrDriver(this.entry) }
    }

    observe(own: GrSample, link: Link): Snapshot {
        const { ms } = own
        const prediction = predictPose(this.remote, ms)
        if (this.opponent && prediction) prediction.pose = this.opponent.predict(own, this.remote.at(-1)!, prediction)
        const other = prediction?.pose ?? this.grid
        const gap = grGap(own, other)
        const flags = this.contactFlags(ms, prediction, gap)
        const ghost = flags.some(Boolean)
        const result = this.result
        result.ghostFlags.push(flags)
        if (ghost && ms > 0) result.ghostMs += stepMs

        const contacts: GrContact[] = []
        for (const decision of this.pending) {
            this.applyDecision(own, other, decision, ghost, contacts)
        }
        this.pending.length = 0
        if (this.rollback) {
            if (ghost) this.rollback.reset()
            else {
                const shift = this.rollback.advance(ms, this.entry.car)
                result.correctionM = Math.max(result.correctionM, shift)
                if (shift > 1e-8) result.correctionMs += stepMs
            }
        }

        const stability = result.stability
        stability?.depthM.push(0)
        let contactPose: GrSample | undefined
        let tracked: GrSample | undefined
        if (ghost) {
            this.releaseContact(ms)
        } else if (!this.closed && prediction && (this.scope !== 'first' || !this.predictions.length)) {
            contactPose = this.scope === 'first' ? prediction.pose : this.project(prediction.pose)
            if (this.stable && this.expected && this.lastImpact) {
                tracked = this.stable.track(this.expected.predicted, contactPose)
                contactPose = tracked
            }
            const impact = this.predictContact(ms, prediction, link, contactPose)
            if (impact) {
                contacts.push(impact.contact)
                if (this.stable) tracked = shiftedPose(contactPose, 1 - this.index, impact)
            }
        }

        if (contacts.length && result.reactionMs === null) {
            result.reactionMs = ms
            result.gapM = gap
        }
        if (contacts.length || prediction?.ghost) this.trajectory = undefined
        if (this.trajectory) {
            const clear = !ghost && !!prediction?.reliable && !this.claimed && gap > 2 * releaseGap
            const active = this.trajectory.advance(ms, this.entry.car, this.entry.command, clear)
            if (this.trajectory.metrics) result.trajectory = this.trajectory.metrics
            if (!active) this.trajectory = undefined
        }

        const pose = { ms, ...sampleGrDriver(this.entry) }
        if (stability) {
            const previous = result.frames.at(-1)?.cars[this.index]
            const shift = Math.hypot(pose.x - own.x, pose.z - own.z)
            const torque = previous ? Math.abs(pose.torqueNm - previous.torqueNm) : 0
            stability.shiftM.push(shift)
            stability.maxOwnerShiftM = Math.max(stability.maxOwnerShiftM, shift)
            stability.maxTorqueStepNm = Math.max(stability.maxTorqueStepNm, torque)
            if (shift > .05) stability.sharpShifts++
            if (torque > 1) stability.sharpTorqueSteps++
        }

        this.recordViews(pose, other, ghost, contacts, contactPose, !!prediction?.reliable, tracked)
        this.rollback?.save(ms, this.entry.car)
        const applied = this.appliedMotion()
        const snapshot = {
            pose, stale: prediction?.ghost ?? ms > expiryMs,
            free: offsetPose(pose, motion(), applied),
        }
        if (this.pair) return snapshot
        return {
            ...snapshot, motion: applied, throughMs: this.throughMs,
            predictedMs: this.predictions.at(-1)?.ms ?? -1,
        }
    }

    private appliedMotion() {
        const total = this.offsets[this.index]
        return this.rollback?.applied(total) ?? total
    }

    private releaseContact(ms: number) {
        this.steps.reset()
        this.pair?.clearConfirmation()
        if (this.scope === 'first' || !this.claimed) return
        if (this.predictedEpisode) this.predictedEpisode.releaseMs = ms
        this.predictedEpisode = undefined
        this.releasedMs = ms
        this.claimed = false
    }

    private predictContact(ms: number,
        prediction: NonNullable<ReturnType<typeof predictPose>>,
        link: Link,
        other: GrSample) {
        const own = { ms, ...sampleGrDriver(this.entry) }
        const [a, b] = this.index === 0 ? [own, other] : [other, own]
        const gap = grGap(a, b)
        if (gap > releaseGap && this.scope !== 'first' && this.claimed) {
            this.releaseContact(ms)
        }
        if (gap > 0) return
        const stability = this.result.stability
        if (stability) {
            stability.depthM[stability.depthM.length - 1] = -gap
            stability.maxDepthM = Math.max(stability.maxDepthM, -gap)
        }
        if (!this.claimed) {
            this.claimed = true
            this.result.claimMs ??= ms
            const pose = offsetPose(own, motion(), this.appliedMotion())
            link.sendClaim(this.index, { type: 'claim', pose })
        }

        if (this.mode === 'wait') return
        if (this.mode === 'adaptive') {
            if (!prediction.reliable) return
            const continuing = this.stable && this.predictedEpisode
            const recent = this.lastImpact && ms - this.lastImpact.ms < expiryMs
                && (!this.pair || this.pair.canContinueAfterRelease(a, b, this.lastImpact, this.releasedMs))
            if (!continuing && !recent && !confidentContact(a, b, prediction.ageMs)) return
        }
        const impact = this.steps.resolve(a, b, this.pair?.previousContact(ms, this.releasedMs))
        if (!impact) return
        this.rollback?.limitPredictionShift(impact)
        if (this.pair) {
            this.pair.predict(impact)
            this.lastImpact = impact
        }
        this.predictedEpisode ??= { startMs: ms, afterMs: this.releasedMs }
        this.predictions.push({ ...impact, episode: this.predictedEpisode })
        this.rollback?.predict(impact)
        const delta = motion()
        this.updateOffsets(impact, 1)
        accumulate(delta, impact, this.index)
        applyMotion(this.entry.car, ms, delta, false)
        if (this.result.decisionMs === null) this.result.status = 'Предварительный отклик'
        return impact
    }

    private project(pose: GrSample) {
        const latest = this.latest
        const impact = this.predictions.at(-1) ?? this.lastImpact
        if (!latest || !impact || impact.ms < this.validFrom || pose.ms - impact.ms > expiryMs) return pose
        if (this.pair && this.expected) {
            const projected = this.pair.project(latest.pose, pose.ms, this.expected.predicted)
            if (projected) return projected
        }
        if (this.stable) return this.stable.project(pose, this.predictions)
        if (!('motion' in latest)) return pose
        if (this.scope === 'first') {
            if (latest.predictedMs >= 0 || latest.throughMs >= 0 || !('responses' in impact)) return pose
            return shiftedPose(pose, 1 - this.index, impact, false)
        }
        return offsetPose(pose, this.offsets[1 - this.index], latest.motion)
    }

    private recordViews(own: GrSample,
        other: GrSample,
        ghost: boolean,
        contacts: GrContact[],
        contactPose: GrSample | undefined,
        reliable: boolean,
        tracked?: GrSample) {
        const { ms } = own
        const result = this.result
        const visible = ghost ? other : tracked ?? this.project(other)
        const cars = this.index === 0 ? [own, other] : [other, own]
        const snapshotFrame = { ms, cars, contacts }
        const predictedFrame = { ms, cars: this.index === 0 ? [own, visible] : [visible, own], contacts }
        result.baselineFrames.push(snapshotFrame)
        result.frames.push(predictedFrame)

        if (ghost) this.expected = undefined
        let smoothSnapshots
        let smoothPrediction
        if (this.scope === 'smooth') {
            const start = this.latest ? undefined : predictPose([this.grid], ms)!.pose
            const initialFrame = start && { ms, cars: this.index === 0 ? [own, start] : [start, own], contacts }
            smoothSnapshots = this.baselineSmoothing.track(initialFrame ?? snapshotFrame, this.index, ghost)
            smoothPrediction = this.predictedSmoothing.track(initialFrame ?? predictedFrame, this.index, ghost)
        } else {
            smoothSnapshots = this.baselineSmoothing.record(snapshotFrame, this.index,
                this.expected?.baseline, !ghost && reliable, contactPose)
            smoothPrediction = this.predictedSmoothing.record(predictedFrame, this.index,
                this.expected?.predicted, !ghost && reliable, contactPose)
        }

        if (contactPose) {
            measureContactOffset(result.baseline, other, contactPose)
            measureContactOffset(result.predicted, visible, contactPose)
            measureContactOffset(result.smoothing.baseline, smoothSnapshots, contactPose)
            measureContactOffset(result.smoothing.predicted, smoothPrediction, contactPose)
        }

        if (ghost) return
        if (this.expected) {
            measureCorrection(result.baseline, other, this.expected.baseline)
            measureCorrection(result.predicted, visible, this.expected.predicted)
        }

        const baseline = this.opponent?.expected ?? predictPose(this.remote, ms + stepMs)!.pose
        const predicted = tracked ? predictPose([tracked], ms + stepMs)!.pose : this.project(baseline)
        this.expected = { baseline, predicted }
    }

    private contactFlags(ms: number, prediction: ReturnType<typeof predictPose>, gap: number) {
        const flags = [...this.flags]
        if (prediction?.ghost) this.localRecoveryMs = ms + recoveryMs
        if (flags.some(Boolean) || !prediction || prediction.ghost) this.needsClearance = true
        if (this.needsClearance && !flags.some(Boolean)) {
            if (prediction?.reliable && ms >= this.localRecoveryMs && gap > releaseGap) {
                this.needsClearance = false
                this.validFrom = ms
            } else {
                flags[1 - this.index] = true
            }
        }
        return flags
    }

    private updateOffsets(impact: Impact, sign: number) {
        for (const i of [0, 1]) accumulate(this.offsets[i], impact, i, sign)
    }

    private applyDecision(own: GrSample,
        other: GrSample,
        decision: Confirmation,
        ghost: boolean,
        contacts: GrContact[]) {
        const { ms } = own
        const { throughMs, rejected } = decision
        const hits = decision.type === 'interval' ? decision.intervals : decision.hits
        const result = this.result
        if (result.interval) result.interval.packets++
        if (this.trajectory && decision.type === 'decision' && (ghost || rejected
            || hits.some(hit => hit.ms < this.validFrom || ms - hit.ms > expiryMs)
            || !this.trajectory.confirm(decision.hits, throughMs, ms))) this.trajectory = undefined

        this.throughMs = throughMs
        this.closed = this.scope === 'first'
        if (hits.length || rejected) result.decisionMs ??= ms
        const [a, b] = this.index === 0 ? [own, other] : [other, own]
        const delta = motion()
        let start = 0
        for (let i = 1; i < hits.length; i++) {
            if (hits[i].id === hits[start].id) continue
            this.reconcile(a, b, hits.slice(start, i), hits[i].ms - stepMs, ghost, delta, contacts)
            start = i
        }
        this.reconcile(a, b, start ? hits.slice(start) : hits, throughMs, ghost, delta, contacts)
        if (rejected) {
            if (ghost || throughMs < this.validFrom || ms - throughMs > expiryMs) result.status = 'Решение устарело'
            else result.status = result.events.length ? 'Последняя заявка отклонена' : 'Заявка отклонена'
        }
        if (this.rollback) return
        if (this.stable) {
            delta.x = -ms / 1000 * delta.vx
            delta.z = -ms / 1000 * delta.vz
            delta.yaw = -ms / 1000 * delta.spin
        }
        if (this.pair) addMotion(this.offsets[this.index], delta)
        const shift = applyMotion(this.entry.car, ms, delta, this.scope !== 'first')
        result.correctionM = Math.max(result.correctionM, shift)
        if (shift > 1e-8) result.correctionMs += stepMs
    }

    private canReplacePrediction(hits: GrInterval[], ms: number) {
        const first = hits[0]
        if (this.scope === 'first' || !first) return true
        if (first.contact.started) return first.ms >= this.validFrom && ms - first.ms <= expiryMs
        const last = hits.at(-1)!
        const from = 'fromMs' in last ? last.fromMs : last.ms
        return first.id === this.acceptedEpisode && from >= this.validFrom && ms - from <= expiryMs
    }

    private reconcile(a: GrSample,
        b: GrSample,
        hits: GrInterval[],
        throughMs: number,
        ghost: boolean,
        delta: Motion,
        contacts: GrContact[]) {
        const { ms } = a
        const result = this.result
        const valid = !ghost && throughMs >= this.validFrom && ms - throughMs <= expiryMs
        const next = this.predictions[0]
        const first = hits[0]
        const match = throughMs === this.throughMs && first?.contact.started && next?.contact.started
            && matchesStart(next, first, this.pair)
        const cutoff = match ? Math.max(throughMs, next.ms) : throughMs

        const canReplace = this.canReplacePrediction(hits, ms)
        const freshFrom = Math.max(this.validFrom, ms - expiryMs)
        const partial = result.interval && hits.find(hit =>
            'fromMs' in hit && hit.fromMs < freshFrom && hit.ms >= freshFrom)
        let corrected = false
        while (this.predictions.length && this.predictions[0].ms <= cutoff) {
            const predicted = this.predictions.shift()!
            if (!this.pair) this.updateOffsets(predicted, -1)
            if (!valid || !canReplace || predicted.ms < freshFrom || partial && predicted.ms <= partial.ms) continue
            if (this.rollback) this.rollback.revise(predicted, -1)
            else accumulate(delta, predicted, this.index, -1)
            if (this.scope === 'first' || !first?.contact.started || matchesStart(predicted, first, this.pair)) corrected = true
        }

        for (const hit of hits) {
            const { id, step } = hit
            const previous = result.events.at(-1)
            if (previous && (id < previous.id || id === previous.id && step <= previous.step)) {
                result.duplicates++
                continue
            }
            const event: GrEvent = { id, step, ms: hit.ms, decisionMs: ms, status: 'skipped' }
            result.events.push(event)
            const count = 'totals' in hit ? hit.count : 1
            const metrics = result.interval
            if (metrics) {
                metrics.intervals++
                if (hit.contact.started) metrics.starts++
                metrics.skipped += count
            }

            // Хост вернёт весь импульс к следующему снимку, даже если поздний толчок уже нельзя применять.
            if (!this.pair && hit.ms >= this.resetMs) {
                if ('totals' in hit) {
                    for (const i of [0, 1]) addMotion(this.offsets[i], hit.totals[i])
                } else this.updateOffsets(hit, 1)
            }
            const fromMs = 'totals' in hit ? hit.fromMs : hit.ms
            if (!valid || fromMs < freshFrom || this.rollback && hit.ms < stepMs) {
                result.status = 'Решение устарело'
                continue
            }
            if (!hit.contact.started && id !== this.acceptedEpisode) continue
            if (!corrected && (passed(hit, a, b) || this.pair && hit.ms <= this.releasedMs)) {
                result.status = 'Машины разошлись'
                continue
            }
            this.acceptedEpisode = id
            this.lastImpact = hit
            this.stable?.confirm(hit)
            if (!corrected && 'responses' in hit && hit.contact.started) this.pair?.confirm(hit)
            if ('totals' in hit) addMotion(delta, hit.totals[this.index])
            else if (this.rollback) this.rollback.revise(hit, 1)
            else accumulate(delta, hit, this.index)
            event.status = corrected ? 'corrected' : 'applied'
            if (metrics) {
                metrics.skipped -= count
                metrics[event.status] += count
            }
            if (!corrected && !('totals' in hit)) contacts.push(hit.contact)
            result.status = corrected ? 'Прогноз уточнён' : 'По решению хоста'
        }
    }
}

function measureOverlap(view: ViewMetrics | SmoothedView, frame: Frame) {
    const overlap = -grGap(frame.cars[0], frame.cars[1])
    if (overlap <= 0) return
    view.overlapMs += stepMs
    if (overlap > view.maxOverlapM) {
        view.maxOverlapM = overlap
        view.peakMs = frame.ms
    }
}

function measure(owner: OwnerResult, index: number, reference: Frame[], noContact: boolean) {
    for (let i = 0; i < reference.length; i++) {
        const target = reference[i].cars[index]
        const { cars } = owner.frames[i]
        const car = cars[index]
        if (!owner.ghostFlags[i].some(Boolean)) {
            const baseline = owner.baselineFrames[i]
            measureOverlap(owner.baseline, baseline)
            measureOverlap(owner.predicted, owner.frames[i])
            measureOverlap(owner.smoothing.baseline, owner.smoothing.baseline.frames[i])
            measureOverlap(owner.smoothing.predicted, owner.smoothing.predicted.frames[i])
            if (noContact) {
                const other = baseline.cars[1 - index]
                const visible = cars[1 - index]
                const shift = Math.hypot(other.x - visible.x, other.z - visible.z)
                owner.predicted.falseShiftM = Math.max(owner.predicted.falseShiftM, shift)
            }
        }
        owner.finalErrorM = Math.hypot(car.x - target.x, car.z - target.z)
        owner.maxErrorM = Math.max(owner.maxErrorM, owner.finalErrorM)
        const angle = car.yaw - target.yaw
        owner.maxYawErrorRad = Math.max(owner.maxYawErrorRad, Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))))
        owner.maxTorqueErrorNm = Math.max(owner.maxTorqueErrorNm, Math.abs(car.torqueNm - target.torqueNm))
    }
    owner.maxOverlapM = owner.predicted.maxOverlapM
}

const controls = new Map<string, Frame[]>()
const references = new Map<string, Frame[]>()

function recording(id: string, collisions: boolean) {
    const cache = collisions ? references : controls
    if (!cache.has(id)) cache.set(id, runGrScenario(id, collisions).frames)
    return cache.get(id)!
}

function experiment(id: string, mode: GrMode, options: GrLinkOptions, scope: GrScope) {
    const scenario = grScenarios.find(item => item.id === id)
    if (scenario?.drivers.length !== 2) throw new Error('Нужны два водителя GR86')
    if (options.phaseMs % stepMs !== 0 || options.phaseMs < 0 || options.phaseMs >= snapshotMs) {
        throw new Error('Фаза отправки должна совпадать с шагом физики внутри периода снимков')
    }
    const free = scope === 'first' ? recording(id, false) : undefined
    const host = new Host(scope)
    const entries = scenario.drivers.map(startGrDriver)
    const owners = entries.map((entry, i) =>
        new Owner(i, entry, mode, { ms: 0, ...sampleGrDriver(entries[1 - i]) }, scope, !!options.measureTraffic))
    const frames: Frame[] = []
    const costs = options.measureTraffic ? owners.map((): number[] => []) : undefined
    const events: GrLinkEvents<Snapshot, Message> = {
        hostPose(i, snapshot) {
            host.receive(i, snapshot)
        },
        remotePose(to, _from, snapshot) {
            owners[to].receivePose(snapshot)
        },
        claim(i, message) {
            if (message.type === 'claim') host.claim(i, message.pose)
        },
        decision(i, message) {
            owners[i].receive(message)
        },
    }

    function step(ms: number, link: Link) {
        link.advance(ms)
        host.update(ms, link)
        link.advance(ms)
        const cars = owners.map((owner, i) => {
            const begin = costs ? performance.now() : 0
            const own = owner.advance(ms)
            const snapshot = owner.observe(own, link)
            costs?.[i].push(performance.now() - begin)
            if (ms % snapshotMs === options.phaseMs) {
                if (free) snapshot.free = { ms, ...free[ms / stepMs].cars[i] }
                link.sendPose(i, snapshot)
            }
            return snapshot.pose
        })
        link.advance(ms)
        const contacts = owners.flatMap(owner => owner.result.frames.at(-1)!.contacts)
        frames.push({ ms, cars, contacts })
    }

    function finish(link: Link): GrNetworkRun {
        const reference = recording(id, true)
        for (const owner of owners) owner.rollback?.finish()
        const results = owners.map(owner => owner.result)
        costs?.forEach((ticks, i) => {
            ticks.sort((a, b) => a - b)
            results[i].timing = {
                ticks: ticks.length, elapsedMs: ticks.reduce((sum, cost) => sum + cost, 0),
                p95CostMs: ticks[Math.ceil(ticks.length * .95) - 1], maxCostMs: ticks.at(-1)!,
            }
        })
        const referenceMs = reference.find(frame => frame.contacts.length)?.ms ?? null
        results.forEach((result, i) => measure(result, i, reference, referenceMs === null))
        return {
            id, mode, scope, episodes: host.episodes, options, frames, reference, owners: results, stats: { ...link.stats },
            referenceMs,
            hostMs: host.hostMs, contactMs: host.contactMs, hostStatus: host.status,
        }
    }
    return { events, step, finish }
}

export function runGrNetwork(id: string, mode: GrMode, options: GrLinkOptions, scope: GrScope = 'first') {
    if (scope === 'rollback' || scope === 'opponent' || usesIntervals(scope)) options = { ...options, measureTraffic: true }
    const run = experiment(id, mode, options, scope)
    const link = createVirtualLink(2, options, run.events)
    try {
        for (let ms = 0; ms <= durationMs; ms += stepMs) run.step(ms, link)
        return run.finish(link)
    } finally {
        link.close()
    }
}

export async function runGrRtc(id: string,
    mode: GrMode,
    options: GrLinkOptions,
    signal?: AbortSignal,
    scope: GrScope = 'first') {
    if (scope === 'rollback' || scope === 'opponent' || usesIntervals(scope)) options = { ...options, measureTraffic: true }
    const run = experiment(id, mode, options, scope)
    const link = await openRtcLink(2, options, run.events, signal)
    try {
        const start = performance.now()
        let ms = 0
        while (ms <= durationMs) {
            signal?.throwIfAborted()
            const elapsed = performance.now() - start
            while (ms <= elapsed && ms <= durationMs) {
                run.step(ms, link)
                ms += stepMs
            }
            if (ms <= durationMs) await new Promise(resolve => setTimeout(resolve, stepMs))
        }
        return run.finish(link)
    } finally {
        link.close()
    }
}
