import { Euler, Vector3 } from 'three'
import type { BarrierContacts } from '../physics/collision'
import type { Dynamics } from '../physics/dynamics'
import { selectedVehicle } from '../vehicle/catalog'
import { verticalGap } from './grSpatial'
import { grPose } from './grContact'
import { advancePosition, expiryMs, smoothPoseChange, trackVisiblePose, type DriveSample } from './grPrediction'
import { visiblePoseAtWalls } from './visibleWalls'

const zero = { x: 0, z: 0, yaw: 0 }

export class DriveSampler {
    private readonly angles = new Euler(0, 0, 0, 'YXZ')
    private readonly angular = new Vector3()

    capture(car: Dynamics, ms: number, brake: number, flat = false): DriveSample {
        const { angles, angular } = this
        if (!flat) angles.setFromQuaternion(car.orientation)
        return {
            ms, vehicle: selectedVehicle, ...grPose(car),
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
    private raw?: DriveSample
    private previousMs?: number
    private correction = zero
    private contactCorrection?: typeof zero

    reset(raw?: DriveSample) {
        this.raw = raw
        this.previousMs = undefined
        this.correction = zero
        this.contactCorrection = undefined
    }

    update(own: DriveSample, raw: DriveSample, reliable: boolean, active: boolean) {
        const last = this.raw
        const lastMs = this.previousMs
        const previous = this.correction
        const contact = this.contactCorrection ?? previous
        this.reset(raw)
        if (!reliable) return
        this.previousMs = own.ms
        if (!last || lastMs === undefined || own.ms < lastMs) return

        const elapsedMs = Math.min(own.ms - lastMs, expiryMs)
        const expected = elapsedMs ? advancePosition(last, elapsedMs / 1000) : last

        const dx = expected.x - raw.x
        const dz = expected.z - raw.z
        const angle = expected.yaw - raw.yaw
        const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
        if (Math.hypot(dx, dz) > raw.vehicle.body.width / 2 || Math.abs(yaw) > Math.PI / 4) return

        this.correction = smoothPoseChange({ x: previous.x + dx, z: previous.z + dz, yaw: previous.yaw + yaw })
        if (!active) return

        const change = { x: contact.x + dx, z: contact.z + dz, yaw: contact.yaw + yaw }
        this.contactCorrection = trackVisiblePose(own, raw, change, verticalGap(own, raw))
    }

    visible(active: boolean, sample?: DriveSample, barriers?: BarrierContacts) {
        const raw = this.raw
        if (!raw) return
        const correction = active && this.contactCorrection || this.correction
        const pose = correction === zero ? raw : {
            ...raw, x: raw.x + correction.x, z: raw.z + correction.z,
            yaw: raw.yaw + correction.yaw,
        }
        return visiblePoseAtWalls(sample, pose, barriers)
    }
}
