import type { Wheel } from '../physics/contact'

const minimumDamperPowerW = 700
export const wheelSpinMask = 1 << 4

export function wheelVibrationMask(wheel: Wheel, throttle: number) {
    const damperPower = wheel.damper * Math.abs(wheel.speed)
    const suspension = wheel.work.curbShare || Math.abs(damperPower) >= minimumDamperPowerW
    let mask = suspension ? 1 << wheel.index : 0

    if (throttle > .1 && wheel.appliedLoad > 0) {
        const speed = Math.abs(wheel.contactSpeed)
        if (Math.abs(wheel.rimSpeed) - speed > Math.max(2, speed * .12)) mask |= wheelSpinMask
    }
    return mask
}
