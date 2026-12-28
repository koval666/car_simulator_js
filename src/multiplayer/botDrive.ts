import { airDrag } from '../physics/aerodynamics'
import { botDrivers } from '../profile'
import { crossing, type CompletedLap } from '../timing/lapTimer'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import { botVehicle, type BotLine } from './botLine'
import type { DriveSample } from './grPrediction'
import { Slipstream } from './slipstream'
import type { Response } from './types'
import { rollingWheelMotion } from './wheelMotion'

const dt = 1 / 60
const { boxOffset } = bodyGeometry(botVehicle)

export type BotState = {
    distance: number, speed: number, offset: number, drift: number, angle: number, spin: number
    ghost: number, stalled: number, resets: number, lap: number, gate: number, elapsed: number
}

export function validBotState(state: BotState) {
    if (!state) return false
    const { distance, speed, offset, drift, angle, spin, ghost, stalled, resets, lap, gate, elapsed } = state
    return [distance, speed, offset, drift, angle, spin, elapsed].every(Number.isFinite) &&
        [ghost, stalled, resets, lap, gate].every(Number.isSafeInteger) &&
        Math.abs(distance) <= 10000 && speed >= 0 && speed <= 70 && Math.abs(offset) <= 10 &&
        Math.abs(drift) <= 30 && Math.abs(angle) <= Math.PI && Math.abs(spin) <= 10 &&
        ghost >= 0 && ghost <= 120 && stalled >= 0 && stalled <= 180 && resets >= 0 &&
        lap >= 0 && gate >= -1 && gate <= 2 && (gate === -1 || lap > 0) && elapsed >= 0
}

function clamp(value: number, limit: number) {
    return Math.max(-limit, Math.min(limit, value))
}

function wrap(angle: number) {
    return Math.atan2(Math.sin(angle), Math.cos(angle))
}

type Position = { x: number, z: number, outside: boolean, sample: DriveSample }

export class BotDrive {
    readonly slipstream = new Slipstream()
    private readonly state: BotState
    private readonly pace: number
    private readonly spawn: { distance: number, position: Position }
    private position: Position

    constructor(private readonly line: BotLine,
        index: number,
        saved?: BotState) {

        this.pace = botDrivers[index].pace
        const distance = line.length - 165 - index * 115
        this.state = {
            distance, speed: line.sample(distance).speed * this.pace,
            offset: 0, drift: 0, angle: 0, spin: 0,
            ghost: 120, stalled: 0, resets: 0, lap: 0, gate: -1, elapsed: 0
        }
        const position = this.project()
        if (!position || position.outside) throw new Error('Нет места старта на траектории AI')
        this.spawn = { distance, position }
        this.position = position

        if (saved) {
            this.state = { ...saved }
            this.position = this.project() ?? this.recover()
        }
    }

    get ghost() { return this.state.ghost > 0 }
    get resets() { return this.state.resets }

    get wheelMotion() {
        const { drift, angle, speed } = this.state
        const slip = Math.abs(drift * Math.cos(angle) + speed * Math.sin(angle))
        return rollingWheelMotion(Math.min(3, Math.floor(slip / 3)))
    }

    save(): BotState {
        return { ...this.state }
    }

    pose(ms: number): DriveSample {
        return { ...this.position.sample, ms }
    }

    impact(change: Response) {
        const s = this.state
        const yaw = this.line.sample(s.distance).yaw
        const sin = Math.sin(yaw)
        const cos = Math.cos(yaw)
        s.distance -= sin * change.x + cos * change.z
        s.offset += cos * change.x - sin * change.z
        s.speed = Math.max(0, Math.min(70, s.speed - sin * change.vx - cos * change.vz))
        s.drift = clamp(s.drift + cos * change.vx - sin * change.vz, 30)
        s.spin = clamp(s.spin + change.spin, 10)
    }

    step(): CompletedLap | undefined {
        const s = this.state
        const target = this.line.sample(s.distance).speed * this.pace
        const loss = Math.min(10, Math.abs(s.angle) * 5 + Math.abs(s.drift) * .65)
        this.slipstream.step(dt)
        const savedDrag = this.slipstream.reduction * airDrag(s.speed, botVehicle.dragArea)
        const available = 4.6 - .065 * s.speed + savedDrag / botVehicle.body.mass
        const acceleration = Math.max(-8, Math.min(available, (target - s.speed) / dt)) - loss
        s.speed = Math.max(0, s.speed + acceleration * dt)
        s.distance = (s.distance + s.speed * dt + this.line.length) % this.line.length
        s.drift -= clamp(4 * s.offset + 3.5 * s.drift, 8) * dt
        s.offset += s.drift * dt
        s.spin -= clamp(5 * s.angle + 2.4 * s.spin, 6) * dt
        s.angle = wrap(s.angle + s.spin * dt)
        s.stalled = s.speed < 1 ? s.stalled + 1 : 0
        if (s.ghost) s.ghost--

        const previous = this.position
        const next = Math.abs(s.offset) <= 8 && s.stalled < 180 && this.project()
        if (!next) {
            this.position = this.recover()
            return
        }

        next.sample.brake = acceleration < -1 ? 1 : 0
        next.sample.elevation.vy = (next.sample.elevation.y - previous.sample.elevation.y) / dt
        this.position = next
        return this.timeLap(previous, next)
    }

    private timeLap(previous: Position, next: Position) {
        const s = this.state
        if (next.outside) s.gate = -1
        const gates = this.line.course.gates
        s.elapsed += dt
        for (let i = 0; i < gates.length; i++) {
            const hit = crossing(gates[i], previous, next)
            if (!hit) continue
            if (!hit.forward || next.outside) s.gate = -1
            else if (i === 0) {
                const remainder = (1 - hit.t) * dt
                const result = s.gate === 0 ? { lap: s.lap, time: s.elapsed - remainder } : undefined
                s.lap++
                s.gate = 1
                s.elapsed = remainder
                return result
            } else s.gate = s.gate === i ? (i + 1) % gates.length : -1
        }
    }

    private recover() {
        this.slipstream.reset()
        const s = this.state
        s.gate = -1
        s.resets++
        s.ghost = 120
        s.stalled = s.offset = s.angle = s.spin = s.drift = 0
        for (let i = 0; i < 5; i++) {
            s.distance = (s.distance + 10 + this.line.length) % this.line.length
            s.speed = Math.min(15, this.line.sample(s.distance).speed * this.pace)
            const next = this.project()
            if (next && !next.outside) return next
        }
        s.distance = this.spawn.distance
        s.speed = this.spawn.position.sample.speed
        return this.spawn.position
    }

    private project(): Position | undefined {
        const s = this.state
        const node = this.line.sample(s.distance)
        const sin = Math.sin(node.yaw)
        const cos = Math.cos(node.yaw)
        const x = node.x + s.offset * cos
        const z = node.z - s.offset * sin
        const yaw = wrap(node.yaw + s.angle)
        const road = this.line.support(x, z, yaw, node.y)
        if (!road) return
        const centerX = x + boxOffset * Math.sin(yaw)
        const centerZ = z + boxOffset * Math.cos(yaw)
        if (this.line.touchesWall(centerX, centerZ, yaw, road.y)) return

        const speed = s.speed * (1 + node.curvature * s.offset)
        return {
            x, z, outside: road.outside,
            sample: {
                vehicle: botVehicle, ms: 0, x: centerX, z: centerZ, yaw,
                vx: -sin * speed + cos * s.drift,
                vz: -cos * speed - sin * s.drift,
                speed: Math.hypot(speed, s.drift),
                yawRate: s.speed * node.curvature + s.spin,
                steering: Math.atan(node.curvature * botVehicle.body.wheelbase),
                elevation: { y: road.y, pitch: road.pitch, roll: road.roll, vy: 0 },
                brake: 0, torqueNm: 0
            }
        }
    }
}
