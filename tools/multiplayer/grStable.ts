import { dt } from '../../src/simulation/clock'
import type { GrSample } from './grDetect'
import { accumulate, motion, offsetPose } from './grEpisodes'
import { addMotion, type GrInterval } from './grInterval'
import type { Impact } from './grSteps'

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
