import { dt } from '../simulation/clock'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import { selectedVehicle } from '../vehicle/catalog'
import type { VehicleProfile } from '../vehicle/profile'
import { grSeparation } from './grContact'
import { interpolateWheels } from './interpolation'
import type { OpponentWheel } from './types'

type Elevation = { y: number, vy: number, pitch: number, roll: number }
export type GrSample = {
    vehicle?: VehicleProfile
    ms: number
    x: number
    z: number
    yaw: number
    vx: number
    vz: number
    yawRate: number
    speed: number
    steering: number
    brake: number
    torqueNm: number
    elevation?: Elevation
    wheels?: OpponentWheel[]
}
export type DriveSample = GrSample & { vehicle: VehicleProfile, elevation: Elevation }

export const maxAcceleration = 12
export const accelerationMs = 250
export const expiryMs = 300

export function nextClockOffsetMs(current: number, target: number) {
    const limit = 10 * dt
    return current + Math.max(-limit, Math.min(limit, target - current))
}

export function advancePosition(car: GrSample, seconds: number, dx = 0, dz = 0) {
    const { boxOffset } = bodyGeometry(car.vehicle ?? selectedVehicle)
    const yaw = car.yaw + seconds * car.yawRate
    return {
        yaw,
        x: car.x + car.vx * seconds + dx + boxOffset * (Math.sin(yaw) - Math.sin(car.yaw)),
        z: car.z + car.vz * seconds + dz + boxOffset * (Math.cos(yaw) - Math.cos(car.yaw)),
    }
}

export function advance<T extends GrSample>(car: T, elapsedMs: number, previous?: T): T {
    const seconds = elapsedMs / 1000
    let ax = 0
    let az = 0
    if (previous && previous.ms < car.ms && car.ms - previous.ms <= 100) {
        const scale = 1000 / (car.ms - previous.ms)
        const dx = (car.vx - previous.vx) * scale
        const dz = (car.vz - previous.vz) * scale
        if (Math.hypot(dx, dz) <= maxAcceleration) {
            ax = dx
            az = dz
        }
    }

    const duration = Math.min(elapsedMs, accelerationMs) / 1000
    const displacement = duration * (seconds - duration / 2)
    const vx = car.vx + ax * duration
    const vz = car.vz + az * duration
    const { x, z, yaw } = advancePosition(car, seconds, ax * displacement, az * displacement)
    const result = { ...car, ms: car.ms + elapsedMs, x, z, yaw, vx, vz, speed: Math.hypot(vx, vz) }
    const e = car.elevation
    if (e) result.elevation = { ...e, y: e.y + e.vy * seconds }
    return result
}

function interpolate<T extends GrSample>(a: T, b: T, ms: number): T {
    const { boxOffset } = bodyGeometry(a.vehicle ?? selectedVehicle)
    const t = (ms - a.ms) / (b.ms - a.ms)
    const seconds = (b.ms - a.ms) / 1000
    const mix = (v: number, w: number) => v + (w - v) * t
    const hermite = (d: number, v: number, w: number) =>
        d * t * t * (3 - 2 * t) + seconds * t * (1 - t) * ((1 - t) * v - t * w)
    const angle = b.yaw - a.yaw
    const yaw = a.yaw + hermite(Math.atan2(Math.sin(angle), Math.cos(angle)), a.yawRate, b.yawRate)
    const vx = mix(a.vx, b.vx)
    const vz = mix(a.vz, b.vz)
    const result = {
        ...a, ms, yaw, vx, vz, speed: Math.hypot(vx, vz),
        yawRate: mix(a.yawRate, b.yawRate), torqueNm: mix(a.torqueNm, b.torqueNm),
        steering: mix(a.steering, b.steering), brake: mix(a.brake, b.brake),
        x: a.x + hermite(b.x - a.x, a.vx + boxOffset * a.yawRate * Math.cos(a.yaw),
            b.vx + boxOffset * b.yawRate * Math.cos(b.yaw)),
        z: a.z + hermite(b.z - a.z, a.vz - boxOffset * a.yawRate * Math.sin(a.yaw),
            b.vz - boxOffset * b.yawRate * Math.sin(b.yaw)),
    }
    if (a.elevation && b.elevation) {
        const p = a.elevation
        const q = b.elevation
        const roll = q.roll - p.roll
        result.elevation = {
            y: p.y + hermite(q.y - p.y, p.vy, q.vy),
            vy: mix(p.vy, q.vy),
            pitch: mix(p.pitch, q.pitch),
            roll: p.roll + t * Math.atan2(Math.sin(roll), Math.cos(roll)),
        }
    }
    if (b.wheels) result.wheels = interpolateWheels(a.wheels, b.wheels, t)
    return result
}

export function predictPose<T extends GrSample>(history: readonly T[], ms: number) {
    let lo = 0
    let hi = history.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (history[mid].ms <= ms) lo = mid + 1
        else hi = mid
    }
    if (!lo) return undefined

    const latest = history[lo - 1]
    const next = history[lo]
    const ageMs = ms - latest.ms
    if (!ageMs) return { pose: latest, ageMs, reliable: true, ghost: false }
    if (next && next.ms - latest.ms <= expiryMs) {
        return { pose: interpolate(latest, next, ms), ageMs: 0, reliable: true, ghost: false }
    }
    const pose = advance(latest, Math.min(ageMs, expiryMs), history[lo - 2])
    return { pose, ageMs, reliable: ageMs <= accelerationMs, ghost: ageMs > expiryMs }
}

type Pose = Pick<GrSample, 'x' | 'z' | 'yaw' | 'vehicle'>
const trackingGain = 1 - Math.exp(-dt / .03)
const maxCorrectionStep = 4 * dt
const maxTurnStep = dt
const maxSeparation = .4

export function trackVisiblePose(own: Pose, raw: Pose, change: Pose, verticalGap = -Infinity) {
    const first = (own.vehicle ?? selectedVehicle).body
    const second = (raw.vehicle ?? selectedVehicle).body
    const reach = (first.length + first.width + second.length + second.width) / 2
    const dx = own.x - raw.x
    const dz = own.z - raw.z
    if (dx * dx + dz * dz > reach * reach || verticalGap >= 0) return smoothPoseChange(change)

    const { depth, normal } = grSeparation(own, raw)
    const separation = Math.max(0, Math.min(maxSeparation, depth, -verticalGap))
    return smoothPoseChange(change, normal.x * separation, normal.z * separation)
}

export function smoothPoseChange(change: Pose, targetX = 0, targetZ = 0) {
    const dx = targetX - change.x
    const dz = targetZ - change.z
    const gain = Math.min(trackingGain, maxCorrectionStep / Math.hypot(dx, dz))
    const turn = Math.max(-maxTurnStep, Math.min(maxTurnStep, change.yaw * trackingGain))
    return { x: change.x + dx * gain, z: change.z + dz * gain, yaw: change.yaw - turn }
}
