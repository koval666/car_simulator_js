import { Vector3 } from 'three'
import { Dynamics, type Command } from '../../src/physics/dynamics'
import { dt } from '../../src/simulation/clock'
import { coupe } from '../../src/vehicle/coupe'
import { grPose, releaseGap } from '../../src/multiplayer/grContact'
import { expiryMs, snapshotMs } from './grDetect'
import { accumulate, applyMotion, motion, type GrHit } from './grEpisodes'

const stepMs = dt * 1000
const replayBudget = 8
const maxHistorySteps = (replayBudget - 1) * expiryMs / stepMs
const alignmentMs = 500
const alignmentWeight = .99
const up = new Vector3(0, 1, 0)

export type TrajectoryMetrics = {
    startMs: number
    endMs: number
    distanceM: number
    maxStepM: number
}

function blend(ms: number) {
    const t = ms / alignmentMs
    return alignmentWeight * t * t * (3 - 2 * t)
}

export class GrTrajectory {
    private readonly commands: Command[] = []
    private readonly hits: GrHit[] = []
    private speedChange = 0
    private lastChangeMs = 0
    private replayed = 0
    private nextHit = 0
    private target?: Dynamics
    private elapsedMs = 0
    metrics?: TrajectoryMetrics

    constructor(private readonly index: number,
        private readonly start: { x: number, z: number, yaw?: number, speed: number }) {}

    confirm(hits: GrHit[], throughMs: number, ms: number) {
        for (const hit of hits) {
            if (this.target || hit.id !== 1 || hit.contact.closingSpeed >= 1) return false
            if (this.hits.length && hit.ms - this.hits[0].ms > snapshotMs) return false
            const delta = hit.responses[this.index]
            this.speedChange += Math.hypot(delta.vx, delta.vz) + coupe.length / 2 * Math.abs(delta.spin)
            if (this.speedChange > .2 || Math.hypot(delta.x, delta.z) > releaseGap) return false
            this.hits.push(hit)
        }

        const last = this.hits.at(-1)
        if (!this.target && last && throughMs - last.ms >= snapshotMs) {
            if (ms - this.hits[0].ms > expiryMs) return false
            const { x, z, yaw, speed } = this.start
            this.target = new Dynamics()
            this.target.startRolling(x, z, yaw ?? 0, speed)
        }
        return true
    }

    advance(ms: number, car: Dynamics, command: Command, clear: boolean) {
        if (this.elapsedMs === 0 && this.commands.length >= maxHistorySteps) return false
        const previous = this.commands.at(-1)
        if (previous && (previous.steering !== command.steering || previous.brake !== command.brake)) {
            this.lastChangeMs = ms
        }
        if (this.hits.length && this.lastChangeMs > this.hits[0].ms) return false
        if (ms > 0) this.commands.push({ ...command })
        if (!this.target) return true
        if (!clear) return false

        this.replay(this.target)
        if (this.replayed < this.commands.length) return true
        return this.align(ms, car, this.target)
    }

    private replay(target: Dynamics) {
        const until = Math.min(this.replayed + replayBudget, this.commands.length)
        while (this.replayed < until) {
            target.step(dt, this.commands[this.replayed++])
            const hit = this.hits[this.nextHit]
            if (hit?.ms !== this.replayed * stepMs) continue
            this.nextHit++
            const delta = motion()
            accumulate(delta, hit, this.index)
            applyMotion(target, hit.ms, delta, false)
        }
    }

    private align(ms: number, car: Dynamics, target: Dynamics) {
        const currentYaw = grPose(car).yaw
        if (car.linear.x * Math.sin(currentYaw) + car.linear.z * Math.cos(currentYaw) >= 0) return false
        const angle = grPose(target).yaw - currentYaw
        const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
        const dx = target.center.x - car.center.x
        const dz = target.center.z - car.center.z
        const previous = blend(this.elapsedMs)
        this.elapsedMs += stepMs
        const part = (blend(this.elapsedMs) - previous) / (1 - previous)
        const distance = Math.hypot(dx, dz) * part
        const rotation = yaw * part
        if (distance > .0005 || Math.abs(rotation) > .00005 || car.linear.dot(target.linear) <= 0) return false

        car.center.x += dx * part
        car.center.z += dz * part
        car.orientation.premultiply(car.orientation.clone().setFromAxisAngle(up, rotation))
        car.linear.applyAxisAngle(up, rotation)
        this.metrics ??= { startMs: ms, endMs: ms, distanceM: 0, maxStepM: 0 }
        this.metrics.endMs = ms
        this.metrics.distanceM += distance
        this.metrics.maxStepM = Math.max(this.metrics.maxStepM, distance)
        return this.elapsedMs < alignmentMs
    }
}
