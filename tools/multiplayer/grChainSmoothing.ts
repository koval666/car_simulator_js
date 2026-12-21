import { coupe } from '../../src/vehicle/coupe'
import { grSeparation, releaseGap } from '../../src/multiplayer/grContact'
import { maxVisibleAgeMs, type GrChainOwner } from './grChain'
import type { Frame } from './grRun'
import { sampleGrFrame } from './grView'

type Car = Frame['cars'][number]
type Pose = Pick<Car, 'x' | 'z' | 'yaw'>
type Peak = { m: number, ms: number, car: number }

type GhostFade = {
    car: number
    firstStep: number
    opacity: number[]
    hiddenStep?: number
    returnStep?: number
}

export type GrChainView = {
    frames: Frame[]
    resetSteps: number[]
    ghostFades: GhostFade[]
    maxOffsetM: number
    maxOffsetMs: number
    maxYawOffsetRad: number
    elapsedMs: number
    samples: number
}

export type GrChainViewMetrics = {
    jump: Peak
    activeJump: Peak
    ghostJump: Peak
    shake: Peak
    jumpsOver10Cm: number
    offset: Peak
    ownerError: Peak
}

const displayHz = 60
const pairs = [[0, 1], [0, 2], [1, 2]]
const diameterSquared = coupe.length ** 2 + coupe.width ** 2
const trackingSeconds = .03
const maxCorrectionSpeed = 4
const directDistance = .04
const maxOffset = .8
const ghostCorrectionSpeed = 5
const ghostOffset = 1
const fadeMs = 100
const resetDistance = 2 * maxOffset
const maxTurnRate = 1

function angle(delta: number) {
    return Math.abs(delta) <= Math.PI ? delta : Math.atan2(Math.sin(delta), Math.cos(delta))
}

function distance(a: Pose, b: Pose) {
    return Math.sqrt((a.x - b.x) ** 2 + (a.z - b.z) ** 2)
}

function separate(cars: Car[], index: number, ghosts: boolean[]) {
    for (let iteration = 0; iteration < 3; iteration++) {
        let changed = false
        for (let pair = 0; pair < pairs.length; pair++) {
            if (ghosts[pair]) continue
            const [a, b] = pairs[pair]
            const first = cars[a]
            const second = cars[b]
            if ((first.x - second.x) ** 2 + (first.z - second.z) ** 2 > diameterSquared) continue
            const { depth, normal } = grSeparation(first, second)
            if (depth <= 0) continue
            const shift = a === index || b === index ? depth : depth / 2
            if (a !== index) {
                first.x -= normal.x * shift
                first.z -= normal.z * shift
            }
            if (b !== index) {
                second.x += normal.x * shift
                second.z += normal.z * shift
            }
            changed = true
        }
        if (!changed) break
    }
}

function fullyGhosted(flags: boolean[], car: number) {
    if (car === 0) return flags[0] && flags[1]
    if (car === 1) return flags[0] && flags[2]
    return flags[1] && flags[2]
}

function ghostFades(owner: GrChainOwner, rivals: number[], stepMs: number) {
    const fades: GhostFade[] = []
    for (const car of rivals) {
        const ages = owner.snapshotAgeMs[car]
        let fade: GhostFade | undefined
        let opacity = 1
        for (let step = 1; step < ages.length; step++) {
            if (!fade && ages[step] <= maxVisibleAgeMs - fadeMs) continue
            const limit = Math.max(0, (maxVisibleAgeMs - ages[step]) / fadeMs)
            opacity = fullyGhosted(owner.pairGhostFlags[step], car)
                ? Math.min(1, limit, opacity + stepMs / fadeMs) : 1
            if (opacity === 1) {
                if (fade?.hiddenStep !== undefined) fade.returnStep ??= step
                fade = undefined
                continue
            }
            if (!fade) {
                fade = { car, firstStep: step, opacity: [] }
                fades.push(fade)
            }
            fade.opacity.push(opacity)
            if (opacity === 0) fade.hiddenStep ??= step
            else if (fade.hiddenStep !== undefined) fade.returnStep ??= step
        }
    }
    return fades
}

function track(previous: Car,
    velocity: Car,
    raw: Car,
    target: Car,
    seconds: number,
    ghost: boolean) {

    const expectedX = previous.x + velocity.vx * seconds
    const expectedZ = previous.z + velocity.vz * seconds
    const expectedYaw = previous.yaw + velocity.yawRate * seconds
    const dx = target.x - expectedX
    const dz = target.z - expectedZ
    const changedSpeed = (raw.vx - velocity.vx) ** 2 + (raw.vz - velocity.vz) ** 2 > 1
    const maxStep = (ghost ? ghostCorrectionSpeed : maxCorrectionSpeed) * seconds
    const direct = changedSpeed ? maxStep : Math.min(directDistance, maxStep)
    const yaw = angle(raw.yaw - expectedYaw)
    if (dx * dx + dz * dz <= direct * direct && Math.abs(yaw) <= seconds * maxTurnRate
        && distance(raw, target) <= releaseGap) return

    const gain = 1 - Math.exp(-seconds / trackingSeconds)
    const step = Math.min(gain, maxStep / Math.hypot(dx, dz))
    target.x = expectedX + dx * step
    target.z = expectedZ + dz * step
    const turn = yaw * gain
    target.yaw = expectedYaw + Math.max(-seconds * maxTurnRate, Math.min(seconds * maxTurnRate, turn))
}

function interpolate(raw: Car, from: Car, to: Car, fraction: number): Car {
    const x = from.x + fraction * (to.x - from.x)
    const z = from.z + fraction * (to.z - from.z)
    const yaw = from.yaw + fraction * angle(to.yaw - from.yaw)
    if ((x - raw.x) ** 2 + (z - raw.z) ** 2 < 1e-10 && Math.abs(yaw - raw.yaw) < 1e-6) return raw
    return { ...raw, x, z, yaw }
}

function discontinuity(previous: Car, current: Car, seconds: number) {
    const dx = current.x - previous.x - seconds * previous.vx
    const dz = current.z - previous.z - seconds * previous.vz
    return dx * dx + dz * dz > resetDistance ** 2 || Math.abs(angle(current.yaw - previous.yaw)) > Math.PI / 4
}

function boundary(owner: GrChainOwner, step: number, rivals: number[], seconds: number) {
    const before = owner.pairGhostFlags[step - 1]
    const after = owner.pairGhostFlags[step]
    for (let i = 0; i < after.length; i++) {
        if (before[i] !== after[i]) return true
    }
    const previous = owner.frames[step - 1].cars
    const current = owner.frames[step].cars
    for (const i of rivals) {
        if (discontinuity(previous[i], current[i], seconds)) return true
    }
    return false
}

export function smoothGrChain(owner: GrChainOwner, index: number): GrChainView {
    const begin = performance.now()
    const { frames: source, pairGhostFlags } = owner
    const view: GrChainView = {
        frames: source.slice(), resetSteps: [], ghostFades: [],
        maxOffsetM: 0, maxOffsetMs: 0, maxYawOffsetRad: 0, elapsedMs: 0, samples: 0,
    }
    const last = source.length - 1
    if (!last) return view
    const stepMs = source[1].ms - source[0].ms
    const rivals = [0, 1, 2].filter(i => i !== index)
    view.ghostFades = ghostFades(owner, rivals, stepMs)
    let prior = 0
    let sample = 1
    let velocity = source[0].cars
    while (prior < last) {
        const scheduled = Math.min(last, Math.round(sample * 1000 / (stepMs * displayHz)))
        let next = scheduled
        for (let step = prior + 1; step <= scheduled; step++) {
            if (boundary(owner, step, rivals, stepMs / 1000)) {
                next = step === prior + 1 ? step : step - 1
                break
            }
        }
        if (next === scheduled) sample++
        view.samples++
        const raw = source[next]
        const previous = view.frames[prior]
        const seconds = (raw.ms - previous.ms) / 1000
        const targets = raw.cars.map((car, i) => i === index ? car : { ...car })
        separate(targets, index, pairGhostFlags[next])
        for (const i of rivals) {
            if (next === prior + 1 && discontinuity(source[prior].cars[i], raw.cars[i], seconds)) {
                targets[i] = raw.cars[i]
                if (view.resetSteps.at(-1) !== next) view.resetSteps.push(next)
                continue
            }
            track(previous.cars[i], velocity[i], raw.cars[i], targets[i], seconds, fullyGhosted(pairGhostFlags[next], i))
            if (distance(targets[i], raw.cars[i]) < 1e-5 && Math.abs(targets[i].yaw - raw.cars[i].yaw) < 1e-6) {
                targets[i] = raw.cars[i]
            }
        }
        if (next === scheduled || view.resetSteps.at(-1) === next) velocity = raw.cars

        for (let step = prior + 1; step <= next; step++) {
            const frame = source[step]
            let cars = step === next ? targets : frame.cars
            for (const i of rivals) {
                if (step !== next) {
                    if (previous.cars[i] === source[prior].cars[i] && targets[i] === raw.cars[i]) continue
                    const fraction = (step - prior) / (next - prior)
                    const visible = interpolate(frame.cars[i], previous.cars[i], targets[i], fraction)
                    if (visible === frame.cars[i]) continue
                    if (cars === frame.cars) cars = frame.cars.slice()
                    cars[i] = visible
                }
                const original = frame.cars[i]
                let offset = distance(cars[i], original)
                const limit = fullyGhosted(pairGhostFlags[step], i) ? ghostOffset : maxOffset
                if (offset > limit) {
                    cars[i].x = original.x + (cars[i].x - original.x) * limit / offset
                    cars[i].z = original.z + (cars[i].z - original.z) * limit / offset
                    offset = limit
                }
                if (offset > view.maxOffsetM) {
                    view.maxOffsetM = offset
                    view.maxOffsetMs = frame.ms
                }
                const turn = Math.abs(angle(cars[i].yaw - frame.cars[i].yaw))
                view.maxYawOffsetRad = Math.max(view.maxYawOffsetRad, turn)
            }
            if (cars !== frame.cars && rivals.some(i => cars[i] !== frame.cars[i])) view.frames[step] = { ...frame, cars }
        }
        prior = next
    }
    view.elapsedMs = performance.now() - begin
    return view
}

export function measureChainView(owner: GrChainOwner,
    index: number,
    frames: Frame[],
    actual: Frame[] = owner.frames): GrChainViewMetrics {

    const peak = () => ({ m: 0, ms: 0, car: index === 0 ? 1 : 0 })
    const report = {
        jump: peak(), activeJump: peak(), ghostJump: peak(), shake: peak(),
        jumpsOver10Cm: 0, offset: peak(), ownerError: peak(),
    }
    if (frames.length < 2) return report
    const stepMs = frames[1].ms - frames[0].ms
    let prior = 0
    let sample = 1
    const rivals = [0, 1, 2].filter(i => i !== index)
    let previous = sampleGrFrame(frames, 0).cars
    let previousMs = 0
    let older: typeof previous | undefined
    for (let step = 0; step < frames.length; step++) {
        const { ms, cars } = frames[step]
        const cursor = sample * 1000 / (stepMs * displayHz)
        const visible = step === Math.round(cursor) && cursor <= frames.length - 1
        const lower = Math.floor(cursor)
        const hold = visible && cursor !== lower && rivals.some(i =>
            discontinuity(owner.frames[lower].cars[i], owner.frames[lower + 1].cars[i], stepMs / 1000))
        const current = visible ? sampleGrFrame(frames, hold ? lower : cursor).cars : undefined
        for (let car = 0; car < cars.length; car++) {
            if (car === index) continue
            const pose = cars[car]
            const offset = distance(pose, owner.frames[step].cars[car])
            if (offset > report.offset.m) report.offset = { m: offset, ms, car }
            const error = distance(pose, actual[step].cars[car])
            if (error > report.ownerError.m) report.ownerError = { m: error, ms, car }
            if (!visible) continue
            const previous = frames[prior].cars[car]
            const dt = (ms - frames[prior].ms) / 1000
            const jump = Math.hypot(pose.x - previous.x - dt * previous.vx, pose.z - previous.z - dt * previous.vz)
            const key = owner.ghostFlags[prior][car] || owner.ghostFlags[step][car] ? 'ghostJump' : 'activeJump'
            if (jump > report[key].m) report[key] = { m: jump, ms, car }
            if (jump > report.jump.m) report.jump = { m: jump, ms, car }
            if (jump > .1) report.jumpsOver10Cm++
        }
        if (current) {
            if (older) {
                for (let car = 0; car < current.length; car++) {
                    if (car === index) continue
                    const dx = current[car].x - current[index].x - 2 * (previous[car].x - previous[index].x)
                        + older[car].x - older[index].x
                    const dz = current[car].z - current[index].z - 2 * (previous[car].z - previous[index].z)
                        + older[car].z - older[index].z
                    const shake = Math.hypot(dx, dz)
                    if (shake > report.shake.m) report.shake = { m: shake, ms: previousMs, car }
                }
            }
            older = previous
            previous = current
            previousMs = hold ? frames[lower].ms : ms
            prior = step
            sample++
        }
    }
    return report
}
