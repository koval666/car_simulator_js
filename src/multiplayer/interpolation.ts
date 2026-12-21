import type { OpponentPose } from './types'

function blend(a: number, b: number, t: number) {
    return a + (b - a) * t
}

function angle(a: number, b: number, t: number) {
    const delta = b - a
    return a + Math.atan2(Math.sin(delta), Math.cos(delta)) * t
}

export function interpolateOpponent(previous: OpponentPose | null | undefined,
    current: OpponentPose | null | undefined,
    t: number): OpponentPose | undefined {

    if (!current) return undefined
    if (!previous || previous.generation !== current.generation || t >= 1) return current

    const fraction = Math.max(0, t)
    return {
        generation: current.generation,
        ghost: current.ghost,
        brake: current.brake,
        x: blend(previous.x, current.x, fraction),
        y: blend(previous.y, current.y, fraction),
        z: blend(previous.z, current.z, fraction),
        yaw: angle(previous.yaw, current.yaw, fraction),
        pitch: angle(previous.pitch, current.pitch, fraction),
        roll: angle(previous.roll, current.roll, fraction),
        speed: blend(previous.speed, current.speed, fraction),
        steer: blend(previous.steer, current.steer, fraction),
        alpha: previous.ghost === current.ghost ? blend(previous.alpha, current.alpha, fraction) : current.alpha
    }
}
