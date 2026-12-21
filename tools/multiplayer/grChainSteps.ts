import { Vector3 } from 'three'
import { Dynamics } from '../../src/physics/dynamics'
import { boxOffset, GrContacts, grPose, type GrContact } from '../../src/multiplayer/grContact'
import type { GrSample } from './grDetect'
import type { Response } from '../../src/multiplayer/grSteps'

const up = new Vector3(0, 1, 0)
export const chainIndices = [0, 1, 2] as const

export type ChainStep = { ms: number, contacts: GrContact[], responses: Response[] }

export function packChainSteps(steps: ChainStep[]) {
    const data: number[] = []
    for (const { ms, contacts, responses } of steps) {
        data.push(ms, contacts.length)
        for (const c of contacts) {
            data.push(c.a, c.b, Number(c.started), c.nx, c.nz, c.normalImpulse,
                c.tangentImpulse, c.x, c.z, c.depth, c.closingSpeed)
        }
        for (const r of responses) data.push(r.x, r.z, r.vx, r.vz, r.spin)
    }
    return data
}

export function unpackChainSteps(data: number[]) {
    const steps: ChainStep[] = []
    let i = 0
    while (i < data.length) {
        const ms = data[i++]
        const count = data[i++]
        const contacts: GrContact[] = []
        for (let j = 0; j < count; j++) {
            contacts.push({
                a: data[i++], b: data[i++], started: !!data[i++], nx: data[i++], nz: data[i++],
                normalImpulse: data[i++], tangentImpulse: data[i++], x: data[i++], z: data[i++],
                depth: data[i++], closingSpeed: data[i++],
            })
        }
        const responses = chainIndices.map(() => ({
            x: data[i++], z: data[i++], vx: data[i++], vz: data[i++], spin: data[i++],
        }))
        steps.push({ ms, contacts, responses })
    }
    return steps
}

export class GrChainSteps {
    private readonly bodies = chainIndices.map(() => new Dynamics())
    private contacts = new GrContacts()

    reset() {
        this.contacts = new GrContacts()
    }

    resolve(ms: number,
        poses: GrSample[],
        allowed: (a: number, b: number) => boolean): ChainStep | undefined {

        for (const i of chainIndices) {
            const { x, z, yaw, vx, vz, yawRate } = poses[i]
            const body = this.bodies[i]
            body.orientation.setFromAxisAngle(up, yaw)
            body.center.set(x - boxOffset * Math.sin(yaw), 0, z - boxOffset * Math.cos(yaw))
            body.linear.set(vx, 0, vz)
            body.angular.set(0, yawRate, 0)
        }
        const contacts = this.contacts.solve(this.bodies, undefined, allowed)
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
        return { ms, contacts, responses }
    }
}
