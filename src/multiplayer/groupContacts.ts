import { Quaternion, Vector3 } from 'three'
import { Dynamics } from '../physics/dynamics'
import { GrContacts, releaseGap } from './grContact'
import { addDelta, motion } from './grDriveContact'
import type { DriveSample } from './grPrediction'
import { orientation, PairContact, project, response } from './grSpatial'
import { response as planarResponse, restoreBody } from './grSteps'
import { involving, pairBit, slots, type GroupDecision } from './groupTypes'

export const pairs = [[0, 1], [0, 2], [1, 2]] as const
const up = new Vector3(0, 1, 0)

export function nearby(a: DriveSample, b: DriveSample) {
    const dx = a.x - b.x
    const dy = a.elevation.y - b.elevation.y
    const dz = a.z - b.z
    return dx * dx + dy * dy + dz * dz < 36
}

type ContactStep = Pick<GroupDecision, 'pairs' | 'started' | 'changes' | 'singles' | 'time'>

export class GroupContacts {
    private readonly bodies = slots.map(() => new Dynamics())
    private solver = new GrContacts()
    private touching = false

    reset() {
        if (this.touching) this.solver = new GrContacts()
        this.touching = false
    }

    resolve(poses: DriveSample[], active: number): ContactStep | undefined {
        let close = 0
        for (const [a, b] of pairs) {
            const bit = pairBit(a, b)
            if (!(active & bit) || !nearby(poses[a], poses[b])) continue
            if (new PairContact(poses[a], poses[b]).gap <= releaseGap) close |= bit
        }
        if (!close) {
            this.reset()
            return
        }

        const joint = !!(close & (close - 1))
        const previous = joint ? this.solver.copy() : undefined
        const { contacts, changes } = this.solve(poses, close, this.solver)
        if (!contacts.length) return
        this.touching = true

        const step: ContactStep = { time: poses[0].ms, pairs: 0, started: 0, changes, singles: [] }
        for (const { a, b, started } of contacts) {
            const pair = pairBit(a, b)
            step.pairs |= pair
            if (started) step.started |= pair
            if (previous && contacts.length > 1) {
                const single = this.solve(poses, pair, previous.copy())
                step.singles.push({ pair, first: single.changes[a], second: single.changes[b] })
            }
        }
        return step
    }

    private solve(poses: DriveSample[], mask: number, solver: GrContacts) {
        const normal = new Vector3()
        const rotations = poses.map(orientation)
        for (const i of slots) {
            if (mask & involving(i)) normal.add(up.clone().applyQuaternion(rotations[i]))
        }
        const toPlane = new Quaternion().setFromUnitVectors(normal.normalize(), up)
        const projected = poses.map((pose, i) => project(pose, rotations[i], toPlane))
        for (const i of slots) restoreBody(this.bodies[i], projected[i])
        const contacts = solver.solve(this.bodies, undefined, (a, b) => !!(mask & pairBit(a, b)))
        const toWorld = toPlane.invert()
        const changes = this.bodies.map((body, i) => response(planarResponse(body, projected[i]), toWorld))
        return { contacts, changes }
    }
}

export class ContactBatch {
    readonly changes = slots.map(motion)
    readonly singles: { pair: number, first: ReturnType<typeof motion>, second: ReturnType<typeof motion> }[] = []
    pairs = 0
    started = 0

    constructor(readonly time: number, readonly generations: number[], readonly grants: number[]) {}

    append(step: ContactStep) {
        this.pairs |= step.pairs
        this.started |= step.started
        const elapsed = this.time - step.time
        for (const i of slots) addDelta(this.changes[i], step.changes[i], elapsed)
        for (const [a, b] of pairs) {
            const pair = pairBit(a, b)
            if (!(step.pairs & pair)) continue
            let total = this.singles.find(single => single.pair === pair)
            if (!total) {
                total = { pair, first: motion(), second: motion() }
                this.singles.push(total)
            }
            const single = step.singles.find(item => item.pair === pair)
            addDelta(total.first, single?.first ?? step.changes[a], elapsed)
            addDelta(total.second, single?.second ?? step.changes[b], elapsed)
        }
    }
}
