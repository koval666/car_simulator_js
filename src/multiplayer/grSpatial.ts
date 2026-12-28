import { Euler, Quaternion, Vector3 } from 'three'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import { grGap } from './grContact'
import type { DriveSample } from './grPrediction'
import { GrSteps, type Response as PlanarResponse } from './grSteps'
import type { Response } from './types'

const up = new Vector3(0, 1, 0)

export function orientation(pose: DriveSample) {
    const { pitch, roll } = pose.elevation
    return new Quaternion().setFromEuler(new Euler(pitch, pose.yaw, roll, 'YXZ'))
}

export function verticalGap(a: DriveSample, b: DriveSample, ay = a.elevation.y, by = b.elevation.y) {
    const bottomA = ay - bodyGeometry(a.vehicle).sprungCenter[1]
    const bottomB = by - bodyGeometry(b.vehicle).sprungCenter[1]
    return Math.max(bottomA - bottomB - b.vehicle.body.height, bottomB - bottomA - a.vehicle.body.height)
}

export function bodyCenter(pose: DriveSample) {
    const { boxOffset } = bodyGeometry(pose.vehicle)
    return new Vector3(pose.x - boxOffset * Math.sin(pose.yaw), pose.elevation.y,
        pose.z - boxOffset * Math.cos(pose.yaw))
}

export function project(pose: DriveSample, rotation: Quaternion, toPlane: Quaternion) {
    const { boxOffset } = bodyGeometry(pose.vehicle)
    const center = bodyCenter(pose).applyQuaternion(toPlane)
    const velocity = new Vector3(pose.vx, pose.elevation.vy, pose.vz).applyQuaternion(toPlane)
    const back = new Vector3(0, 0, 1).applyQuaternion(rotation).applyQuaternion(toPlane)
    const yaw = Math.atan2(back.x, back.z)
    return {
        ...pose, yaw, x: center.x + boxOffset * Math.sin(yaw), z: center.z + boxOffset * Math.cos(yaw),
        vx: velocity.x, vz: velocity.z, height: center.y,
    }
}

export function response(delta: PlanarResponse, toWorld: Quaternion): Response {
    const shift = new Vector3(delta.x, 0, delta.z).applyQuaternion(toWorld)
    const speed = new Vector3(delta.vx, 0, delta.vz).applyQuaternion(toWorld)
    return { x: shift.x, y: shift.y, z: shift.z, vx: speed.x, vy: speed.y, vz: speed.z, spin: delta.spin }
}

export class PairContact {
    private readonly first
    private readonly second
    private readonly toWorld = new Quaternion()
    readonly gap: number

    constructor(a: DriveSample, b: DriveSample) {
        if (!a.elevation.pitch && !a.elevation.roll && !b.elevation.pitch && !b.elevation.roll) {
            this.first = a
            this.second = b
            this.gap = Math.max(grGap(a, b), verticalGap(a, b))
            return
        }

        const first = orientation(a)
        const second = orientation(b)
        const normal = up.clone().applyQuaternion(first).add(up.clone().applyQuaternion(second)).normalize()
        const toPlane = new Quaternion().setFromUnitVectors(normal, up)
        const left = project(a, first, toPlane)
        const right = project(b, second, toPlane)
        this.first = left
        this.second = right
        this.toWorld.copy(toPlane).invert()
        const vertical = verticalGap(a, b, left.height, right.height)
        this.gap = Math.max(grGap(left, right), vertical)
    }

    resolve(solver: GrSteps) {
        if (this.gap > 0) return
        const hit = solver.resolve(this.first, this.second)
        if (!hit) return
        return { ...hit, responses: hit.responses.map(delta => response(delta, this.toWorld)) }
    }
}
