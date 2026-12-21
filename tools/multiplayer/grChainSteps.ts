import { Vector3 } from 'three'
import { Dynamics } from '../../src/physics/dynamics'
import { boxOffset, GrContacts, grPose, type GrContact } from './grContact'
import type { GrSample } from './grDetect'
import type { Response } from './grSteps'

const up = new Vector3(0, 1, 0)
export const chainIndices = [0, 1, 2] as const

export type ChainStep = { ms: number, contacts: GrContact[], responses: Response[] }

export class GrChainSteps {
    private readonly bodies = chainIndices.map(() => new Dynamics())
    private contacts = new GrContacts()

    reset() {
        this.contacts = new GrContacts()
    }

    resolve(poses: GrSample[]): ChainStep | undefined {
        for (const i of chainIndices) {
            const { x, z, yaw, vx, vz, yawRate } = poses[i]
            const body = this.bodies[i]
            body.orientation.setFromAxisAngle(up, yaw)
            body.center.set(x - boxOffset * Math.sin(yaw), 0, z - boxOffset * Math.cos(yaw))
            body.linear.set(vx, 0, vz)
            body.angular.set(0, yawRate, 0)
        }
        const contacts = this.contacts.solve(this.bodies)
        if (!contacts.length) return

        const responses = this.bodies.map((body, i) => {
            const center = grPose(body)
            const pose = poses[i]
            return {
                x: center.x - pose.x, z: center.z - pose.z,
                vx: body.linear.x - pose.vx, vz: body.linear.z - pose.vz,
                spin: body.angular.y - pose.yawRate,
            }
        })
        return { ms: poses[0].ms, contacts, responses }
    }
}
