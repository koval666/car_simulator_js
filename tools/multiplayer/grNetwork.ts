import { Vector3 } from 'three'
import { Dynamics } from '../../src/physics/dynamics'
import { dt } from '../../src/simulation/clock'
import { boxOffset, GrContacts, grPose, releaseGap, type GrContact } from './grContact'
import { confidentContact, expiryMs, grGap, predictPose, snapshotMs, sweepPair, type GrSample } from './grDetect'
import { createVirtualLink, openRtcLink, type GrLink, type GrLinkEvents, type GrLinkOptions, type GrLinkStats } from './grLink'
import { grScenarios, runGrScenario, sampleGrDriver, startGrDriver, updateGrCommand, type Frame } from './grRun'

export type GrMode = 'predict' | 'adaptive' | 'wait'

const stepMs = dt * 1000
const durationMs = 3000
const recoveryMs = 100

type Response = { x: number, z: number, vx: number, vz: number, spin: number }
type Impact = { ms: number, contact: GrContact, responses: Response[] }
type Snapshot = { pose: GrSample, free: GrSample, stale: boolean, handled: boolean }
type Message =
    | { type: 'claim', pose: GrSample }
    | { type: 'decision', impact: Impact | null }
    | { type: 'ghost', flags: boolean[], ms: number }

type Link = GrLink<Snapshot, Message>

type ViewMetrics = {
    maxOverlapM: number
    peakMs: number | null
    overlapMs: number
    maxCorrectionM: number
    falseShiftM: number
}

type OwnerResult = {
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

function resolveImpact(a: GrSample, b: GrSample): Impact | undefined {
    const poses = [a, b]
    const bodies = poses.map(pose => {
        const body = new Dynamics()
        body.startRolling(pose.x, pose.z, pose.yaw, pose.speed)
        const center = grPose(body)
        body.center.x += pose.x - center.x
        body.center.z += pose.z - center.z
        body.linear.set(pose.vx, 0, pose.vz)
        body.angular.y = pose.yawRate
        return body
    })
    const [contact] = new GrContacts().solve(bodies)
    if (!contact) return
    const responses = bodies.map((body, i) => {
        const center = grPose(body)
        return {
            x: center.x - poses[i].x, z: center.z - poses[i].z,
            vx: body.linear.x - poses[i].vx, vz: body.linear.z - poses[i].vz,
            spin: body.angular.y - poses[i].yawRate,
        }
    })
    return { ms: a.ms, contact, responses }
}

function applyResponse(car: Dynamics,
    index: number,
    ms: number,
    target: Impact | null,
    previous?: Impact) {
    const shift = new Vector3()
    const velocity = new Vector3()
    let spin = 0
    function add(impact: Impact, factor: number) {
        const delta = impact.responses[index]
        const seconds = (ms - impact.ms) / 1000
        shift.x += factor * (delta.x + seconds * delta.vx)
        shift.z += factor * (delta.z + seconds * delta.vz)
        velocity.x += factor * delta.vx
        velocity.z += factor * delta.vz
        spin += factor * delta.spin
    }
    if (target) add(target, 1)
    if (previous) add(previous, -1)
    car.center.add(shift)
    car.linear.add(velocity)
    car.angular.add(new Vector3(0, spin, 0).applyQuaternion(car.orientation.clone().invert()))
    return shift.length()
}

function addLatest(history: GrSample[], pose: GrSample) {
    if (history.length && history.at(-1)!.ms >= pose.ms) return
    history.push(pose)
}

class Host {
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

    receive(owner: number, snapshot: Snapshot) {
        if ((this.poses[owner].at(-1)?.ms ?? -1) >= snapshot.pose.ms) return
        addLatest(this.poses[owner], snapshot.pose)
        this.stale[owner] = snapshot.stale
        addLatest(this.samples[owner], snapshot.free)
    }

    claim(owner: number, pose: GrSample) {
        if (this.hostMs !== null || this.flags.some(Boolean) || pose.ms < this.resumeMs) return
        this.claimMs = Math.min(this.claimMs ?? Infinity, pose.ms)
        addLatest(this.samples[owner], pose)
    }

    update(ms: number, link: Link) {
        this.updateGhosts(ms, link)
        if (this.hostMs !== null || this.flags.some(Boolean)) return
        const [a, b] = this.samples
        if (!a.length || !b.length) return
        const from = Math.max(this.checkedMs + stepMs, a[0].ms, b[0].ms, this.resumeMs)
        const to = Math.min(a.at(-1)!.ms, b.at(-1)!.ms)
        if (to < from) return
        this.checkedMs = to
        const hit = sweepPair(a, b, from, to)
        const impact = hit && resolveImpact(hit.a, hit.b)
        if (impact && ms - impact.ms <= expiryMs) {
            this.publish(ms, link, impact, 'Контакт подтверждён')
        } else if (this.claimMs !== undefined && to >= this.claimMs + 100) {
            this.publish(ms, link, null, 'Заявка отклонена')
        }
    }

    private publish(ms: number, link: Link, impact: Impact | null, status: string) {
        this.status = status
        this.hostMs = ms
        this.contactMs = impact?.ms ?? null
        for (const i of [0, 1]) link.sendDecision(i, { type: 'decision', impact })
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
        if (this.flags.some(Boolean) && this.hostMs === null) {
            this.claimMs = undefined
            this.status = 'Контакты отключались'
        }
    }
}

function passed(impact: Impact, a: GrSample, b: GrSample) {
    const { nx, nz } = impact.contact
    return grGap(a, b) > releaseGap || (b.x - a.x) * nx + (b.z - a.z) * nz < 0
}

function viewMetrics(): ViewMetrics {
    return { maxOverlapM: 0, peakMs: null, overlapMs: 0, maxCorrectionM: 0, falseShiftM: 0 }
}

function visiblePose(pose: GrSample, index: number, impact?: Impact): GrSample {
    if (!impact) return pose

    const delta = impact.responses[index]
    const seconds = (pose.ms - impact.ms) / 1000
    const yaw = pose.yaw + delta.spin * seconds
    const vx = pose.vx + delta.vx
    const vz = pose.vz + delta.vz
    return {
        ...pose, yaw, yawRate: pose.yawRate + delta.spin, vx, vz, speed: Math.hypot(vx, vz),
        x: pose.x + delta.vx * seconds + boxOffset * (Math.sin(yaw) - Math.sin(pose.yaw)),
        z: pose.z + delta.vz * seconds + boxOffset * (Math.cos(yaw) - Math.cos(pose.yaw)),
    }
}

function measureCorrection(view: ViewMetrics, current: GrSample, expected: GrSample) {
    const shift = Math.hypot(current.x - expected.x, current.z - expected.z)
    view.maxCorrectionM = Math.max(view.maxCorrectionM, shift)
}

class Owner {
    readonly result: OwnerResult = {
        frames: [], baselineFrames: [], baseline: viewMetrics(), predicted: viewMetrics(),
        ghostFlags: [], claimMs: null, reactionMs: null, decisionMs: null,
        gapM: null, maxOverlapM: 0, ghostMs: 0, correctionM: 0, correctionMs: 0,
        finalErrorM: 0, maxErrorM: 0, maxYawErrorRad: 0, maxTorqueErrorNm: 0,
        status: 'Нет отклика',
    }
    private readonly remote: GrSample[] = []
    private remoteHandled = false
    private confirmedImpact?: Impact
    private expected?: { baseline: GrSample, predicted: GrSample }
    private flags = [false, false]
    private validFrom = 0
    private needsClearance = true
    private localRecoveryMs = 0
    private prediction?: Impact
    private pending?: Impact | null
    private closed = false

    constructor(private readonly index: number,
        private readonly entry: ReturnType<typeof startGrDriver>,
        private readonly mode: GrMode,
        private readonly grid: GrSample) {}

    receivePose(snapshot: Snapshot) {
        addLatest(this.remote, snapshot.pose)
        if (snapshot.handled) this.remoteHandled = true
    }

    receive(message: Message) {
        if (message.type === 'ghost') {
            this.flags = message.flags
            this.validFrom = message.ms
            if (message.flags.some(Boolean) && this.result.claimMs !== null && !this.closed) {
                this.closed = true
                this.result.status = 'Связь потеряна после заявки'
            }
        } else if (message.type === 'decision' && !this.closed) {
            this.pending = message.impact
        }
    }

    advance(ms: number) {
        if (ms > 0) {
            updateGrCommand(this.entry, ms - stepMs)
            this.entry.car.step(dt, this.entry.command)
        }
        return { ms, ...sampleGrDriver(this.entry) }
    }

    observe(own: GrSample, link: Link) {
        const { ms } = own
        const prediction = predictPose(this.remote, ms)
        const other = prediction?.pose ?? this.grid
        const [a, b] = this.index === 0 ? [own, other] : [other, own]
        const gap = grGap(a, b)
        const flags = this.contactFlags(ms, prediction, gap)
        const ghost = flags.some(Boolean)
        const result = this.result
        result.ghostFlags.push(flags)
        if (ghost && ms > 0) result.ghostMs += stepMs

        let contact: GrContact | undefined
        if (!this.closed && this.pending !== undefined) {
            contact = this.applyDecision(ms, this.pending, ghost, a, b)
        } else if (!this.closed && !this.prediction && !ghost && prediction && gap <= 0) {
            if (result.claimMs === null) {
                result.claimMs = ms
                link.sendClaim(this.index, { type: 'claim', pose: own })
            }
            const confident = prediction.reliable && confidentContact(a, b, prediction.ageMs)
            if (this.mode === 'predict' || this.mode === 'adaptive' && confident) {
                contact = this.tryPredictImpact(ms, a, b)
            }
        }

        if (contact) {
            result.reactionMs = ms
            result.gapM = gap
        }
        const pose = { ms, ...sampleGrDriver(this.entry) }
        this.recordViews(pose, other, ghost, contact)
        return { pose, stale: prediction?.ghost ?? ms > expiryMs, handled: this.closed || !!this.prediction }
    }

    private impactForDisplay(ms: number, ghost: boolean) {
        if (ghost || this.remoteHandled) return
        const impact = this.closed ? this.confirmedImpact : this.prediction
        if (!impact || impact.ms < this.validFrom || ms - impact.ms > expiryMs) return
        return impact
    }

    private recordViews(own: GrSample, other: GrSample, ghost: boolean, contact?: GrContact) {
        const { ms } = own
        const result = this.result
        const remoteIndex = 1 - this.index
        const impact = this.impactForDisplay(ms, ghost)
        const visible = visiblePose(other, remoteIndex, impact)
        const contacts = contact ? [contact] : []
        const cars = this.index === 0 ? [own, other] : [other, own]
        result.baselineFrames.push({ ms, cars, contacts })
        result.frames.push({ ms, cars: this.index === 0 ? [own, visible] : [visible, own], contacts })

        if (ghost) {
            this.expected = undefined
            return
        }
        if (this.expected) {
            measureCorrection(result.baseline, other, this.expected.baseline)
            measureCorrection(result.predicted, visible, this.expected.predicted)
        }

        const baseline = predictPose(this.remote, ms + stepMs)!.pose
        this.expected = { baseline, predicted: visiblePose(baseline, remoteIndex, impact) }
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

    private tryPredictImpact(ms: number, a: GrSample, b: GrSample) {
        const impact = resolveImpact(a, b)
        if (!impact) return
        this.prediction = impact
        applyResponse(this.entry.car, this.index, ms, impact)
        this.result.status = 'Предварительный отклик'
        return impact.contact
    }

    private applyDecision(ms: number,
        impact: Impact | null,
        ghost: boolean,
        a: GrSample,
        b: GrSample) {
        this.closed = true
        const result = this.result
        result.decisionMs = ms
        const sourceMs = impact?.ms ?? result.claimMs
        if (sourceMs === null) {
            result.status = 'Без собственной заявки'
            return
        }
        if (ghost || sourceMs < this.validFrom || ms - sourceMs > expiryMs) {
            result.status = 'Решение устарело'
            return
        }
        if (impact && !this.prediction && passed(impact, a, b)) {
            result.status = 'Машины разошлись'
            return
        }

        this.confirmedImpact = impact ?? undefined
        const shift = applyResponse(this.entry.car, this.index, ms, impact, this.prediction)
        result.correctionM = shift
        result.correctionMs = shift > 1e-8 ? stepMs : 0
        result.status = !impact ? 'Заявка отклонена' : this.prediction ? 'Прогноз уточнён' : 'По решению хоста'
        if (impact && !this.prediction) return impact.contact
    }
}

function measureOverlap(view: ViewMetrics, frame: Frame) {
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

function experiment(id: string, mode: GrMode, options: GrLinkOptions) {
    const scenario = grScenarios.find(item => item.id === id)
    if (scenario?.drivers.length !== 2) throw new Error('Нужны два водителя GR86')
    if (options.phaseMs % stepMs !== 0 || options.phaseMs < 0 || options.phaseMs >= snapshotMs) {
        throw new Error('Фаза отправки должна совпадать с шагом физики внутри периода снимков')
    }
    const free = recording(id, false)
    const host = new Host()
    const owners = scenario.drivers.map((driver, i) =>
        new Owner(i, startGrDriver(driver), mode, { ms: 0, ...free[0].cars[1 - i] }))
    const frames: Frame[] = []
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
            const own = owner.advance(ms)
            const snapshot = owner.observe(own, link)
            if (ms % snapshotMs === options.phaseMs) {
                link.sendPose(i, { ...snapshot, free: { ms, ...free[ms / stepMs].cars[i] } })
            }
            return snapshot.pose
        })
        link.advance(ms)
        const contacts = owners.flatMap(owner => owner.result.frames.at(-1)!.contacts)
        frames.push({ ms, cars, contacts })
    }

    function finish(link: Link): GrNetworkRun {
        const reference = recording(id, true)
        const results = owners.map(owner => owner.result)
        const referenceMs = reference.find(frame => frame.contacts.length)?.ms ?? null
        results.forEach((result, i) => measure(result, i, reference, referenceMs === null))
        return {
            id, mode, options, frames, reference, owners: results, stats: { ...link.stats },
            referenceMs,
            hostMs: host.hostMs, contactMs: host.contactMs, hostStatus: host.status,
        }
    }
    return { events, step, finish }
}

export function runGrNetwork(id: string, mode: GrMode, options: GrLinkOptions) {
    const run = experiment(id, mode, options)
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
    signal?: AbortSignal) {
    const run = experiment(id, mode, options)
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
