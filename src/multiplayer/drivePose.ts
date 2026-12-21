import { Euler, Vector3 } from 'three'
import type { Dynamics } from '../physics/dynamics'
import { coupe } from '../vehicle/coupe'
import { grPose } from './grContact'
import { predictPose, trackVisiblePose, type DriveSample } from './grPrediction'

const zero = { x: 0, z: 0, yaw: 0 }

export class DriveSampler {
    private readonly angles = new Euler(0, 0, 0, 'YXZ')
    private readonly angular = new Vector3()

    capture(car: Dynamics, ms: number, brake: number, flat = false): DriveSample {
        const { angles, angular } = this
        if (!flat) angles.setFromQuaternion(car.orientation)
        return {
            ms, ...grPose(car),
            vx: car.linear.x, vz: car.linear.z,
            speed: Math.hypot(car.linear.x, car.linear.z),
            yawRate: angular.copy(car.angular).applyQuaternion(car.orientation).y,
            elevation: {
                y: flat ? 0 : car.center.y, vy: flat ? 0 : car.linear.y,
                pitch: angles.x, roll: angles.z,
            },
            steering: (car.wheels[0].steer + car.wheels[1].steer) / 2, brake, torqueNm: 0,
        }
    }
}

export class OpponentView {
    private previous?: DriveSample
    private correction = zero

    reset() {
        this.previous = undefined
        this.correction = zero
    }

    visible(own: DriveSample, raw: DriveSample, reliable: boolean) {
        const expected = reliable && this.previous && predictPose([this.previous], own.ms)?.pose
        this.previous = reliable ? { ...raw, ms: own.ms } : undefined
        const previous = this.correction
        this.correction = zero
        if (!expected) return raw
        const dx = expected.x - raw.x
        const dz = expected.z - raw.z
        const angle = expected.yaw - raw.yaw
        const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
        if (Math.hypot(dx, dz) > coupe.width / 2 || Math.abs(yaw) > Math.PI / 4) return raw
        const change = { x: previous.x + dx, z: previous.z + dz, yaw: previous.yaw + yaw }
        const vertical = Math.abs(own.elevation.y - raw.elevation.y) - coupe.height
        this.correction = trackVisiblePose(own, raw, change, vertical)
        return {
            ...raw, x: raw.x + this.correction.x, z: raw.z + this.correction.z,
            yaw: raw.yaw + this.correction.yaw,
        }
    }
}
