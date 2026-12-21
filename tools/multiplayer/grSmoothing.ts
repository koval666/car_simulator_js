import { dt } from '../../src/simulation/clock'
import { coupe } from '../../src/vehicle/coupe'
import { grSeparation, releaseGap } from './grContact'
import { grGap, predictPose, snapshotMs, type GrSample } from './grDetect'
import type { Frame } from './grRun'

type Pose = Pick<GrSample, 'x' | 'z' | 'yaw'>
const zero = { x: 0, z: 0, yaw: 0 }
const retention = Math.exp(-dt * 1000 / snapshotMs)
const maxDistance = .12
const maxAngle = .02
const maxContactDistance = .10

export type SmoothedView = {
    frames: Frame[]
    resetSteps: number[]
    maxCorrectionM: number
    maxCorrectionMs: number | null
    maxContactOffsetM: number
    maxContactOffsetMs: number | null
    maxOffsetM: number
    maxOffsetMs: number | null
    maxYawOffsetRad: number
    maxOverlapM: number
    peakMs: number | null
    overlapMs: number
}

function scale(offset: Pose, factor: number) {
    return { x: offset.x * factor, z: offset.z * factor, yaw: offset.yaw * factor }
}

function shifted(pose: Pose, offset: Pose) {
    return { x: pose.x + offset.x, z: pose.z + offset.z, yaw: pose.yaw + offset.yaw }
}

function limitOverlap(own: Pose, raw: Pose, offset: Pose, contact?: Pose) {
    const gap = grGap(own, raw)
    const minimum = Math.min(0, gap)
    const maximum = releaseGap + 2 * Math.max(0, gap)
    const distance = contact ? Math.max(maxContactDistance, Math.hypot(raw.x - contact.x, raw.z - contact.z)) : 0
    function allowed(candidate: Pose) {
        if (contact && Math.hypot(candidate.x - contact.x, candidate.z - contact.z) > distance) return false
        const visibleGap = grGap(own, candidate)
        return visibleGap >= minimum && visibleGap <= maximum
    }

    if (allowed(shifted(raw, offset))) return offset
    let low = 0
    let high = 1
    for (let i = 0; i < 8; i++) {
        const mid = (low + high) / 2
        if (allowed(shifted(raw, scale(offset, mid)))) low = mid
        else high = mid
    }
    return low ? scale(offset, low) : zero
}

export function limitVisiblePose(own: Pose, raw: Pose, visible: Pose) {
    const angle = visible.yaw - raw.yaw
    const offset = {
        x: visible.x - raw.x,
        z: visible.z - raw.z,
        yaw: Math.atan2(Math.sin(angle), Math.cos(angle)),
    }
    return shifted(raw, limitOverlap(own, raw, offset))
}

function smooth(own: Pose, raw: Pose, change: Pose, contact?: Pose) {
    const distance = Math.hypot(change.x, change.z)
    const angle = Math.abs(change.yaw)
    if (distance < 1e-6 && angle < 1e-6) return zero
    const factor = Math.min(retention, maxDistance / distance, maxAngle / angle)
    return limitOverlap(own, raw, scale(change, factor), contact)
}

const trackingGain = 1 - Math.exp(-dt / .03)
const maxCorrectionStep = 4 * dt
const maxTurnStep = dt
const maxSeparation = .4

function trackVisiblePose(own: Pose, raw: Pose, change: Pose) {
    const { depth, normal } = grSeparation(own, raw)
    const separation = Math.min(maxSeparation, Math.max(0, depth))
    const dx = normal.x * separation - change.x
    const dz = normal.z * separation - change.z
    const gain = Math.min(trackingGain, maxCorrectionStep / Math.hypot(dx, dz))
    const turn = Math.max(-maxTurnStep, Math.min(maxTurnStep, change.yaw * trackingGain))
    return { x: change.x + dx * gain, z: change.z + dz * gain, yaw: change.yaw - turn }
}

export class GrSmoothing {
    readonly view: SmoothedView = {
        frames: [], resetSteps: [], maxCorrectionM: 0, maxCorrectionMs: null,
        maxContactOffsetM: 0, maxContactOffsetMs: null, maxOffsetM: 0, maxOffsetMs: null, maxYawOffsetRad: 0,
        maxOverlapM: 0, peakMs: null, overlapMs: 0,
    }
    private offset: Pose = zero
    private ready = false
    private previousRaw?: GrSample

    track(frame: Frame, index: number, ghost: boolean) {
        const expected = this.previousRaw && predictPose([this.previousRaw], frame.ms)!.pose
        this.previousRaw = ghost ? undefined : { ...frame.cars[1 - index], ms: frame.ms }
        return this.record(frame, index, expected, !ghost, undefined, trackVisiblePose)
    }

    record(frame: Frame,
        index: number,
        expected: GrSample | undefined,
        reliable: boolean,
        contact?: Pose,
        filter = smooth) {
        const { ms, cars } = frame
        const raw = cars[1 - index]
        const view = this.view
        const previous = this.offset
        this.offset = zero
        let reset = !reliable || !this.ready || !expected
        if (expected) {
            const dx = expected.x - raw.x
            const dz = expected.z - raw.z
            const angle = expected.yaw - raw.yaw
            const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
            if (Math.hypot(dx, dz) > coupe.width / 2 || Math.abs(yaw) > Math.PI / 4) reset = true
            const change = { x: previous.x + dx, z: previous.z + dz, yaw: previous.yaw + yaw }
            if (!reset) this.offset = filter(cars[index], raw, change, contact)
            const jump = Math.hypot(change.x - this.offset.x, change.z - this.offset.z)
            if (jump > view.maxCorrectionM) {
                view.maxCorrectionM = jump
                view.maxCorrectionMs = ms
            }
        }
        if (reset) view.resetSteps.push(view.frames.length)
        this.ready = reliable
        if (this.offset === zero) {
            view.frames.push(frame)
            return raw
        }

        const distance = Math.hypot(this.offset.x, this.offset.z)
        if (distance > view.maxOffsetM) {
            view.maxOffsetM = distance
            view.maxOffsetMs = ms
        }
        view.maxYawOffsetRad = Math.max(view.maxYawOffsetRad, Math.abs(this.offset.yaw))
        const visible = cars.slice()
        visible[1 - index] = { ...raw, ...shifted(raw, this.offset) }
        view.frames.push({ ...frame, cars: visible })
        return visible[1 - index]
    }
}
