import { Quaternion, Vector3 } from 'three'
import type { Dynamics } from '../physics/dynamics'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import { selectedVehicle } from '../vehicle/catalog'
import { GrContacts, grPose, type GrContact } from './grContact'
import type { GrSample } from './grPrediction'

export type Response = { x: number, z: number, vx: number, vz: number, spin: number }
export type Impact = { ms: number, contact: GrContact, responses: Response[] }

const up = new Vector3(0, 1, 0)

export class ProjectedBody {
    readonly orientation = new Quaternion()
    readonly center = new Vector3()
    readonly linear = new Vector3()
    readonly angular = new Vector3()
    vehicle = selectedVehicle

    restore(pose: GrSample) {
        this.vehicle = pose.vehicle ?? selectedVehicle
        const { boxOffset } = bodyGeometry(this.vehicle)
        this.orientation.setFromAxisAngle(up, pose.yaw)
        this.center.set(pose.x - boxOffset * Math.sin(pose.yaw), 0, pose.z - boxOffset * Math.cos(pose.yaw))
        this.linear.set(pose.vx, 0, pose.vz)
        this.angular.set(0, pose.yawRate, 0)
    }

    response(pose: GrSample): Response {
        const center = grPose(this)
        return {
            x: center.x - pose.x, z: center.z - pose.z,
            vx: this.linear.x - pose.vx, vz: this.linear.z - pose.vz,
            spin: this.angular.y - pose.yawRate,
        }
    }
}

export class GrSteps {
    private readonly bodies = [new ProjectedBody(), new ProjectedBody()]
    private contacts = new GrContacts()

    reset() {
        this.contacts = new GrContacts()
    }

    resolve(a: GrSample, b: GrSample, previous?: GrContact): Impact | undefined {
        const [first, second] = this.bodies
        first.restore(a)
        second.restore(b)
        const [contact] = this.contacts.solve(this.bodies, previous)
        if (!contact) return

        return { ms: a.ms, contact, responses: [first.response(a), second.response(b)] }
    }
}

export function shiftedPose(pose: GrSample, index: number, impact: Impact, includeShift = true): GrSample {
    const { boxOffset } = bodyGeometry(pose.vehicle ?? selectedVehicle)
    const delta = impact.responses[index]
    const seconds = (pose.ms - impact.ms) / 1000
    const yaw = pose.yaw + delta.spin * seconds
    const vx = pose.vx + delta.vx
    const vz = pose.vz + delta.vz
    const x = pose.x + (includeShift ? delta.x : 0) + delta.vx * seconds
    const z = pose.z + (includeShift ? delta.z : 0) + delta.vz * seconds
    return {
        ...pose, yaw, yawRate: pose.yawRate + delta.spin, vx, vz, speed: Math.hypot(vx, vz),
        x: x + boxOffset * (Math.sin(yaw) - Math.sin(pose.yaw)),
        z: z + boxOffset * (Math.cos(yaw) - Math.cos(pose.yaw)),
    }
}

export type Motion = Response & { yaw: number }

export function motion(): Motion {
    return { x: 0, z: 0, yaw: 0, vx: 0, vz: 0, spin: 0 }
}

export function offsetPose<T extends GrSample>(pose: T, add: Motion, subtract = motion()): T {
    const { boxOffset } = bodyGeometry(pose.vehicle ?? selectedVehicle)
    const seconds = pose.ms / 1000
    const spin = add.spin - subtract.spin
    const yaw = pose.yaw + add.yaw - subtract.yaw + spin * seconds
    const vx = pose.vx + add.vx - subtract.vx
    const vz = pose.vz + add.vz - subtract.vz
    return {
        ...pose, yaw, yawRate: pose.yawRate + spin, vx, vz, speed: Math.hypot(vx, vz),
        x: pose.x + add.x - subtract.x + seconds * (add.vx - subtract.vx)
            + boxOffset * (Math.sin(yaw) - Math.sin(pose.yaw)),
        z: pose.z + add.z - subtract.z + seconds * (add.vz - subtract.vz)
            + boxOffset * (Math.cos(yaw) - Math.cos(pose.yaw)),
    }
}

export function applyMotion(car: Dynamics, ms: number, delta: Motion, rotate: boolean) {
    const seconds = ms / 1000
    const dx = delta.x + seconds * delta.vx
    const dz = delta.z + seconds * delta.vz
    car.center.x += dx
    car.center.z += dz
    car.linear.x += delta.vx
    car.linear.z += delta.vz
    car.angular.add(new Vector3(0, delta.spin, 0).applyQuaternion(car.orientation.clone().invert()))
    if (rotate) {
        const axis = new Vector3(0, 1, 0)
        const yaw = delta.yaw + seconds * delta.spin
        car.orientation.premultiply(car.orientation.clone().setFromAxisAngle(axis, yaw))
    }
    return Math.hypot(dx, dz)
}
