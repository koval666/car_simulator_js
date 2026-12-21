import { dt } from '../../src/simulation/clock'
import { coupe } from '../../src/vehicle/coupe'
import { boxOffset, releaseGap } from '../../src/multiplayer/grContact'
import { expiryMs, predictPose, snapshotMs, type GrSample } from './grDetect'
import { accumulate, motion, offsetPose } from './grEpisodes'
import { addMotion, type GrInterval } from './grInterval'
import type { Impact } from '../../src/multiplayer/grSteps'

const trackingSeconds = .04
const gain = dt / (trackingSeconds + dt)

export class GrStable {
    private readonly confirmed: GrInterval[] = []
    private snapshotMs = -1

    constructor(private readonly other: number) {}

    reset() {
        this.confirmed.length = 0
        this.snapshotMs = -1
    }

    receiveSnapshot(ms: number) {
        this.snapshotMs = ms
        while (this.confirmed.length && this.confirmed[0].ms <= ms) this.confirmed.shift()
    }

    confirm(hit: GrInterval) {
        if (hit.ms > this.snapshotMs) this.confirmed.push(hit)
    }

    project(pose: GrSample, predictions: readonly Impact[]) {
        const extra = motion()
        for (const hit of this.confirmed) {
            if ('totals' in hit) addMotion(extra, hit.totals[this.other])
            else accumulate(extra, hit, this.other)
        }
        for (const hit of predictions) {
            if (hit.ms > this.snapshotMs) accumulate(extra, hit, this.other)
        }
        return offsetPose(pose, extra)
    }

    track(expected: GrSample, measured: GrSample): GrSample {
        const angle = measured.yaw - expected.yaw
        const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
        if (Math.hypot(measured.x - expected.x, measured.z - expected.z) > 1 || Math.abs(yaw) > Math.PI / 2) {
            return measured
        }
        const pose = { ...measured }
        for (const key of ['x', 'z', 'vx', 'vz', 'yawRate'] as const) {
            pose[key] = expected[key] + (measured[key] - expected[key]) * gain
        }
        pose.yaw = expected.yaw + yaw * gain
        pose.speed = Math.hypot(pose.vx, pose.vz)
        return pose
    }
}

const maxShiftM = .02
const cornerRadius = Math.hypot(coupe.length / 2 + Math.abs(boxOffset), coupe.width / 2)

export class GrPair {
    private startMs = -1
    private lastMs = -Infinity
    private deep = false
    private confirmedStart?: Impact

    reset() {
        this.lastMs = -Infinity
        this.confirmedStart = undefined
    }

    clearConfirmation() {
        this.confirmedStart = undefined
    }

    confirm(hit: Impact) {
        this.confirmedStart = hit
    }

    previousContact(ms: number, releasedMs: number) {
        const start = this.confirmedStart
        if (!start || start.ms <= releasedMs || ms - start.ms > expiryMs) return
        return start.contact
    }

    canContinueAfterRelease(a: GrSample,
        b: GrSample,
        last: GrInterval | Impact,
        releasedMs: number) {
        if (last.ms >= releasedMs) return true

        const { nx, nz } = last.contact
        const sliding = Math.abs((a.vx - b.vx) * nz - (a.vz - b.vz) * nx)
        const turning = cornerRadius * (Math.abs(a.yawRate) + Math.abs(b.yawRate))
        const seconds = Math.max(snapshotMs, a.ms - releasedMs) / 1000
        return (sliding + turning) * seconds > releaseGap
    }

    predict(impact: Impact) {
        if (impact.ms - this.lastMs > expiryMs) {
            this.startMs = impact.ms
            this.deep = impact.contact.depth > maxShiftM
        }
        this.lastMs = impact.ms
        for (const response of impact.responses) {
            const shift = Math.hypot(response.x, response.z)
            if (shift <= maxShiftM) continue
            response.x *= maxShiftM / shift
            response.z *= maxShiftM / shift
        }
    }

    project(latest: GrSample, ms: number, expected: GrSample) {
        if (ms - this.lastMs > expiryMs) return
        if (latest.ms < this.startMs) return expected
        if (this.deep) return predictPose([latest], ms)!.pose
    }
}
