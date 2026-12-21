import { Vector3 } from 'three'
import { Dynamics } from '../../src/physics/dynamics'
import { boxOffset, GrContacts, grPose, type GrContact } from './grContact'
import type { GrSample } from './grDetect'

export type Response = { x: number, z: number, vx: number, vz: number, spin: number }
export type Impact = { ms: number, contact: GrContact, responses: Response[] }

const up = new Vector3(0, 1, 0)

function restoreBody(body: Dynamics, pose: GrSample) {
    body.orientation.setFromAxisAngle(up, pose.yaw)
    body.center.set(pose.x - boxOffset * Math.sin(pose.yaw), 0, pose.z - boxOffset * Math.cos(pose.yaw))
    body.linear.set(pose.vx, 0, pose.vz)
    body.angular.set(0, pose.yawRate, 0)
}

function response(body: Dynamics, pose: GrSample): Response {
    const center = grPose(body)
    return {
        x: center.x - pose.x, z: center.z - pose.z,
        vx: body.linear.x - pose.vx, vz: body.linear.z - pose.vz,
        spin: body.angular.y - pose.yawRate,
    }
}

export class GrSteps {
    private readonly bodies = [new Dynamics(), new Dynamics()]
    private contacts = new GrContacts()

    reset() {
        this.contacts = new GrContacts()
    }

    resolve(a: GrSample, b: GrSample, previous?: GrContact): Impact | undefined {
        const [first, second] = this.bodies
        restoreBody(first, a)
        restoreBody(second, b)
        const [contact] = this.contacts.solve(this.bodies, previous)
        if (!contact) return

        return { ms: a.ms, contact, responses: [response(first, a), response(second, b)] }
    }
}

export function shiftedPose(pose: GrSample, index: number, impact: Impact, includeShift = true): GrSample {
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
