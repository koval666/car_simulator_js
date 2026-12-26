import { Quaternion, Vector3 } from 'three'
import { Dynamics } from '../physics/dynamics'
import { GrContacts, releaseGap } from './grContact'
import { addDelta, motion } from './grDriveContact'
import type { DriveSample } from './grPrediction'
import { orientation, PairContact, project, response } from './grSpatial'
import { response as planarResponse, restoreBody } from './grSteps'
import { pairIndex, pairs, type GroupDecision, type GroupSlot } from './groupTypes'
import type { Response } from './types'

const up = new Vector3(0, 1, 0)

export function nearby(a: DriveSample, b: DriveSample) {
    const dx = a.x - b.x
    const dy = a.elevation.y - b.elevation.y
    const dz = a.z - b.z
    return dx * dx + dy * dy + dz * dz < 36
}

type ContactStep = {
    changes: Response[]
    contacts: { index: number, started: boolean, single?: Response[] }[]
}

function contactPlanes(close: Set<number>, rotations: Quaternion[]) {
    const groups = rotations.map((_, i) => [i])
    for (const index of close) {
        const { a, b } = pairs[index]
        if (groups[a] === groups[b]) continue
        const joined = groups[a].concat(groups[b])
        for (const i of joined) groups[i] = joined
    }
    const planes: Quaternion[] = []
    for (const group of groups) {
        if (planes[group[0]]) continue
        const normal = new Vector3()
        for (const i of group) normal.add(up.clone().applyQuaternion(rotations[i]))
        const toPlane = new Quaternion().setFromUnitVectors(normal.normalize(), up)
        for (const i of group) planes[i] = toPlane
    }
    return planes
}

export class GroupContacts {
    private readonly bodies: Dynamics[]
    private solver = new GrContacts()
    private touching = false

    constructor(limit: number) {
        this.bodies = Array.from({ length: limit }, () => new Dynamics())
    }

    reset() {
        if (this.touching) this.solver = new GrContacts()
        this.touching = false
    }

    resolve(poses: DriveSample[], active: Set<number>): ContactStep | undefined {
        const close = new Set<number>()
        for (const index of active) {
            const { a, b } = pairs[index]
            if (!nearby(poses[a], poses[b])) continue
            if (new PairContact(poses[a], poses[b]).gap <= releaseGap) close.add(index)
        }
        if (!close.size) {
            this.reset()
            return
        }

        const previous = close.size > 1 ? this.solver.copy() : undefined
        const { contacts, changes } = this.solve(poses, close, this.solver)
        if (!contacts.length) return
        this.touching = true

        const step: ContactStep = { changes, contacts: [] }
        for (const { a, b, started } of contacts) {
            const index = pairIndex(a, b)
            const shared = contacts.some(hit => pairIndex(hit.a, hit.b) !== index
                && (hit.a === a || hit.a === b || hit.b === a || hit.b === b))
            const single = previous && shared ? this.solve(poses, new Set([index]), previous.copy()).changes : undefined
            step.contacts.push({ index, started, single })
        }
        return step
    }

    private solve(poses: DriveSample[], close: Set<number>, solver: GrContacts) {
        const rotations = poses.map(orientation)
        const planes = contactPlanes(close, rotations)
        const projected = poses.map((pose, i) => project(pose, rotations[i], planes[i]))
        this.bodies.forEach((body, i) => restoreBody(body, projected[i]))
        const contacts = solver.solve(this.bodies, undefined, (a, b) => close.has(pairIndex(a, b)))
        const changes = this.bodies.map((body, i) =>
            response(planarResponse(body, projected[i]), planes[i].clone().invert()))
        return { contacts, changes }
    }
}

export class ContactBatch {
    readonly changes
    private readonly hits = new Map<number, {
        started: boolean
        first: ReturnType<typeof motion>
        second: ReturnType<typeof motion>
    }>()

    constructor(readonly time: number, readonly generations: number[], readonly grants: number[]) {
        this.changes = generations.map(motion)
    }

    append(step: ContactStep, time: number) {
        const elapsed = this.time - time
        this.changes.forEach((total, i) => addDelta(total, step.changes[i], elapsed))
        for (const { index, started, single } of step.contacts) {
            const { a, b } = pairs[index]
            const hit = this.hits.get(index) ?? { started: false, first: motion(), second: motion() }
            hit.started ||= started
            const changes = single ?? step.changes
            addDelta(hit.first, changes[a], elapsed)
            addDelta(hit.second, changes[b], elapsed)
            this.hits.set(index, hit)
        }
    }

    decision(slot: GroupSlot, recipient: GroupSlot, decision: number): GroupDecision | undefined {
        const contacts: GroupDecision['contacts'] = []
        for (const [index, hit] of this.hits) {
            const { a, b } = pairs[index]
            if (recipient !== a && recipient !== b) continue
            const peer = recipient === a ? b : a
            contacts.push({
                peer, generation: this.generations[peer], grant: this.grants[index],
                started: hit.started, single: recipient === a ? hit.first : hit.second,
            })
        }
        if (!contacts.length) return
        if (contacts.length === 1) delete contacts[0].single

        return {
            type: 'impact', slot, recipient, time: this.time, decision,
            generation: this.generations[recipient], hostGeneration: this.generations[slot],
            change: this.changes[recipient], contacts,
        }
    }
}
