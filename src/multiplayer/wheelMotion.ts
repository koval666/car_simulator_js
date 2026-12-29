import type { Dynamics } from '../physics/dynamics'
import { dt } from '../simulation/clock'
import type { VehicleProfile } from '../vehicle/profile'
import { smokeStrength } from '../vehicle/tireSmoke'
import type { DriveSample } from './grPrediction'
import type { OpponentWheel } from './types'

type Motion = Pick<DriveSample, 'vx' | 'vz' | 'yaw' | 'vehicle'>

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

function wheelRadius(vehicle: VehicleProfile, index: number) {
    return (index < 2 ? vehicle.front : vehicle.rear).tire.radius
}

export function encodeWheelMotion(wheels: Dynamics['wheels'], motion: Motion) {
    const speed = forwardSpeed(motion)
    let packed = 0
    for (const wheel of wheels) {
        const { work, appliedLoad, omega, index } = wheel
        const power = (work.slip - work.looseSlip - work.curbSlip) / dt
        const smoke = Math.ceil(3 * smokeStrength(appliedLoad, power))
        packed |= rotationCode(omega, speed / wheelRadius(motion.vehicle, index)) << (5 * index)
        packed |= smoke << (20 + 2 * index)
    }
    return packed
}

export function rollingWheelMotion(smoke: number) {
    let packed = 0
    for (let i = 0; i < 4; i++) {
        packed |= 16 << (5 * i)
        packed |= smoke << (20 + 2 * i)
    }
    return packed
}

export function decodeWheelMotion(packed: number, motion: Motion): OpponentWheel[] {
    const speed = forwardSpeed(motion)
    const wheels: OpponentWheel[] = []
    for (let i = 0; i < 4; i++) {
        const rolling = speed / wheelRadius(motion.vehicle, i)
        const code = (packed >>> (5 * i)) & 31
        const level = code - 16
        const omega = code ? rolling + level * Math.abs(level) : 0
        const smoke = ((packed >>> (20 + 2 * i)) & 3) / 3
        wheels.push({ omega, smoke })
    }
    return wheels
}
