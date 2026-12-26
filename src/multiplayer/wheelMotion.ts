import type { Dynamics } from '../physics/dynamics'
import { dt } from '../simulation/clock'
import { coupe, hubs } from '../vehicle/coupe'
import { smokeStrength } from '../vehicle/tireSmoke'
import type { DriveSnapshot, OpponentWheel } from './types'

type Motion = Pick<DriveSnapshot, 'vx' | 'vz' | 'yaw'>

export function forwardSpeed({ vx, vz, yaw }: Motion) {
    return -vx * Math.sin(yaw) - vz * Math.cos(yaw)
}

function rotationCode(omega: number, rolling: number) {
    const delta = omega - rolling
    const level = Math.sign(delta) * Math.min(15, Math.round(Math.sqrt(Math.abs(delta))))
    const estimate = rolling + level * Math.abs(level)
    if (omega * estimate <= 0 || Math.abs(omega) < Math.abs(estimate - omega)) return 0
    return level + 16
}

export function encodeWheelMotion(wheels: Dynamics['wheels'], motion: Motion) {
    const rolling = forwardSpeed(motion) / coupe.radius
    let packed = 0
    for (const wheel of wheels) {
        const { work, appliedLoad, omega, index } = wheel
        const power = (work.slip - work.looseSlip - work.curbSlip) / dt
        const smoke = Math.ceil(3 * smokeStrength(appliedLoad, power))
        packed |= rotationCode(omega, rolling) << (5 * index)
        packed |= smoke << (20 + 2 * index)
    }
    return packed
}

export function rollingWheelMotion(smoke: number) {
    let packed = 0
    for (let i = 0; i < hubs.length; i++) {
        packed |= 16 << (5 * i)
        packed |= smoke << (20 + 2 * i)
    }
    return packed
}

export function decodeWheelMotion(packed: number, motion: Motion): OpponentWheel[] {
    const rolling = forwardSpeed(motion) / coupe.radius
    return hubs.map((_, i) => {
        const code = (packed >>> (5 * i)) & 31
        const level = code - 16
        const omega = code ? rolling + level * Math.abs(level) : 0
        const smoke = ((packed >>> (20 + 2 * i)) & 3) / 3
        return { omega, smoke }
    })
}
