import { dt } from '../../src/simulation/clock'
import { boxOffset } from '../../src/multiplayer/grContact'
import { expiryMs, type GrSample, type predictPose } from './grDetect'
import { applyMotion, motion, offsetPose } from './grEpisodes'
import { sampleGrDriver, startGrDriver } from './grRun'

const stepMs = dt * 1000
const rangeM = 20
const zero = motion()
type Prediction = NonNullable<ReturnType<typeof predictPose>>

export type OpponentMetrics = {
    runs: number
    steps: number
    maxSteps: number
    skips: number
    elapsedMs: number
    maxCostMs: number
    p95CostMs: number
}

function correction(source: GrSample, target: GrSample) {
    const seconds = target.ms / 1000
    const vx = target.vx - source.vx
    const vz = target.vz - source.vz
    const spin = target.yawRate - source.yawRate
    const turn = target.yaw - source.yaw
    return {
        vx, vz, spin,
        yaw: Math.atan2(Math.sin(turn), Math.cos(turn)) - spin * seconds,
        x: target.x - source.x - boxOffset * (Math.sin(target.yaw) - Math.sin(source.yaw)) - vx * seconds,
        z: target.z - source.z - boxOffset * (Math.cos(target.yaw) - Math.cos(source.yaw)) - vz * seconds,
    }
}

function measureCosts(costs: number[]): OpponentMetrics {
    return {
        runs: 0, steps: 0, maxSteps: 0, skips: 0, elapsedMs: 0, maxCostMs: 0,
        get p95CostMs() {
            return costs.slice().sort((a, b) => a - b)[Math.ceil(.95 * costs.length) - 1] ?? 0
        },
    }
}

export class GrOpponent {
    private readonly costs: number[] = []
    readonly metrics = measureCosts(this.costs)
    private readonly history = new Array<GrSample | undefined>(Math.ceil(expiryMs / stepMs) + 1)
    private offsets = motion()
    private entry?: ReturnType<typeof startGrDriver>
    private snapshotMs = -1
    expected?: GrSample

    predict(own: GrSample, latest: GrSample, prediction: Prediction) {
        const { pose, reliable } = prediction
        if (!reliable || Math.hypot(own.x - pose.x, own.z - pose.z) > rangeM) {
            this.entry = undefined
            this.expected = undefined
            this.metrics.skips++
            return pose
        }

        const begin = performance.now()
        const ms = own.ms
        if (!this.entry) {
            this.entry = startGrDriver({
                x: pose.x - boxOffset * Math.sin(pose.yaw),
                z: pose.z - boxOffset * Math.cos(pose.yaw),
                yaw: pose.yaw, speed: pose.speed,
            })
            this.entry.car.linear.set(pose.vx, 0, pose.vz)
            this.entry.car.angular.y = pose.yawRate
            this.snapshotMs = latest.ms
            this.offsets = motion()
            this.history.fill(undefined)
            this.metrics.runs++
        } else if (this.snapshotMs !== latest.ms) {
            this.align(latest, pose)
            this.snapshotMs = latest.ms
        }

        const { car, command } = this.entry
        command.steering = latest.steering
        command.brake = latest.brake
        const current = { ms, ...sampleGrDriver(this.entry) }
        this.history[ms / stepMs % this.history.length] = offsetPose(current, zero, this.offsets)
        car.step(dt, command)
        this.expected = { ms: ms + stepMs, ...sampleGrDriver(this.entry) }

        const cost = performance.now() - begin
        this.costs.push(cost)
        this.metrics.steps++
        this.metrics.maxSteps = 1
        this.metrics.elapsedMs += cost
        this.metrics.maxCostMs = Math.max(cost, this.metrics.maxCostMs)
        return current
    }

    private align(latest: GrSample, fallback: GrSample) {
        const saved = this.history[latest.ms / stepMs % this.history.length]
        const delta = saved?.ms === latest.ms
            ? correction(offsetPose(saved, this.offsets), latest)
            : correction(this.expected!, fallback)
        applyMotion(this.entry!.car, fallback.ms, delta, true)

        const total = this.offsets
        total.x += delta.x
        total.z += delta.z
        total.yaw += delta.yaw
        total.vx += delta.vx
        total.vz += delta.vz
        total.spin += delta.spin
    }
}
