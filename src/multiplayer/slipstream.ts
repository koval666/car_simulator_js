import { bodyGeometry } from '../vehicle/bodyGeometry'
import type { DriveSample } from './grPrediction'
import { pairIndex } from './groupTypes'

const estimatedPeakReduction = .25
const responseSeconds = .15

function fade(distance: number) {
    return distance >= 1 ? 0 : 1 - distance * distance * (3 - 2 * distance)
}

function movingForward(pose: DriveSample) {
    return -pose.vx * Math.sin(pose.yaw) - pose.vz * Math.cos(pose.yaw) > .9 * pose.speed
}

function dragReduction(follower: DriveSample, leader: DriveSample) {
    if (!movingForward(leader)) return 0
    const backX = -leader.vx / leader.speed
    const backZ = -leader.vz / leader.speed
    const dx = follower.x - leader.x
    const dz = follower.z - leader.z
    const distance = dx * backX + dz * backZ
    const front = leader.vehicle.body
    const rear = follower.vehicle.body
    const gap = Math.max(0, distance - (front.length + rear.length) / 2)
    if (distance <= 0 || gap >= 10 * front.length) return 0

    const offset = Math.abs(dx * backZ - dz * backX)
    const width = (front.width + rear.width) / 2 + .035 * gap
    if (offset >= width) return 0
    const pitch = (leader.elevation.pitch + follower.elevation.pitch) / 2
    const leaderRoad = leader.elevation.y - bodyGeometry(leader.vehicle).sprungCenter[1]
    const followerRoad = follower.elevation.y - bodyGeometry(follower.vehicle).sprungCenter[1]
    const height = Math.abs(leaderRoad - followerRoad - distance * Math.tan(pitch))
    const alignment = -(follower.vx * backX + follower.vz * backZ) / follower.speed
    const speedFactor = Math.min(1, leader.speed / Math.max(25, follower.speed))
    const wake = fade(gap / (10 * front.length)) / (1 + gap / (2 * front.length))
    return estimatedPeakReduction * speedFactor * wake * fade(offset / width)
        * fade(height / front.height) * fade(Math.max(0, 1 - alignment) / .1)
}

export class Slipstream {
    private target = 0
    reduction = 0

    reset() {
        this.target = this.reduction = 0
    }

    sample(slot: number, poses: DriveSample[], active: ReadonlySet<number>) {
        this.target = 0
        const follower = poses[slot]
        if (!active.size || !movingForward(follower)) return
        for (let i = 0; i < poses.length; i++) {
            if (slot === i || !active.has(pairIndex(slot, i))) continue
            this.target = Math.max(this.target, dragReduction(follower, poses[i]))
        }
    }

    step(dt: number, alone = false) {
        if (alone) this.target = 0
        this.reduction += (this.target - this.reduction) * (1 - Math.exp(-dt / responseSeconds))
    }
}
