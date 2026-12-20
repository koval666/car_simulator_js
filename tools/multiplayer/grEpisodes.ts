import { Vector3 } from 'three'
import type { Dynamics } from '../../src/physics/dynamics'
import { boxOffset } from './grContact'
import type { GrSample } from './grDetect'
import type { Impact, Response } from './grSteps'

export type GrEpisode = {
    id: number
    startMs: number
    endMs: number
    hostMs: number
    steps: number
    normalImpulse: number
    tangentImpulse: number
}

export type GrHit = Impact & { id: number, step: number }

export type GrEvent = {
    id: number
    step: number
    ms: number
    decisionMs: number
    status: 'applied' | 'corrected' | 'skipped'
}

export function recordHit(episodes: GrEpisode[], hostMs: number, impact: Impact): GrHit {
    const { ms, contact } = impact
    if (contact.started) {
        episodes.push({
            id: episodes.length + 1, startMs: ms, endMs: ms, hostMs,
            steps: 0, normalImpulse: 0, tangentImpulse: 0,
        })
    }
    const current = episodes.at(-1)!
    current.endMs = ms
    current.normalImpulse += contact.normalImpulse
    current.tangentImpulse += Math.abs(contact.tangentImpulse)
    current.steps++
    return { ...impact, id: current.id, step: current.steps }
}

export type Motion = Response & { yaw: number }

export function motion(): Motion {
    return { x: 0, z: 0, yaw: 0, vx: 0, vz: 0, spin: 0 }
}

export function accumulate(sum: Motion, impact: Impact, index: number, sign = 1) {
    const delta = impact.responses[index]
    const seconds = impact.ms / 1000
    sum.x += sign * (delta.x - seconds * delta.vx)
    sum.z += sign * (delta.z - seconds * delta.vz)
    sum.yaw -= sign * seconds * delta.spin
    sum.vx += sign * delta.vx
    sum.vz += sign * delta.vz
    sum.spin += sign * delta.spin
}

export function offsetPose(pose: GrSample, add: Motion, subtract = motion()): GrSample {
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
