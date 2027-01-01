import type { Wheel } from './contact'
import { coupe } from '../vehicle/coupe'
import type { SuspensionForces } from '../vehicle/profile'

const { front, rear } = coupe

function damper(profile: SuspensionForces, speed: number) {
    const bump = speed >= 0
    const slow = bump ? profile.bumpDamping : profile.reboundDamping
    const fast = bump ? profile.fastBumpDamping : profile.fastReboundDamping
    const threshold = bump ? profile.bumpThreshold : profile.reboundThreshold
    if (Math.abs(speed) <= threshold || slow === fast) return slow * speed
    return fast * speed + Math.sign(speed) * (slow - fast) * threshold
}

function stop(profile: SuspensionForces, travel: number) {
    const compression = Math.max(0, travel - profile.stopBump)
    const extension = Math.max(0, -travel - profile.stopDroop)
    return profile.stopRate * (compression - extension)
        + (profile.progressiveStopRate ?? 0) * (compression ** 2 - extension ** 2)
}

function measureWheel(wheel: Wheel, tune: typeof front | typeof rear, side: number) {
    const { travel, speed, preload } = wheel
    const ratio = 1 + tune.leverageGain * travel
    if (tune.springForceDeltaAt) {
        wheel.spring = preload + tune.springForceDeltaAt(travel)
    } else {
        const stroke = travel * (1 + ratio) / 2
        const rate = tune.springRate + tune.spring.progressiveRate * Math.abs(stroke)
        wheel.spring = (preload + rate * stroke) * ratio
    }

    wheel.damper = damper(tune.spring, speed) * ratio ** 2
    wheel.camber = -side * tune.camberGain * travel
    wheel.stopForce = stop(tune.spring, travel)
}

function measureAxle(left: Wheel, right: Wheel, tune: typeof front | typeof rear) {
    measureWheel(left, tune, -1)
    measureWheel(right, tune, 1)

    const heave = tune.heave
    if (heave) {
        const travel = (left.travel + right.travel) / 2
        const speed = (left.speed + right.speed) / 2
        const spring = heave.rate * travel + heave.progressiveRate * Math.abs(travel) * travel / 2
        const damping = damper(heave, speed) / 2
        const stopForce = stop(heave, travel) / 2
        left.spring += spring
        right.spring += spring
        left.damper += damping
        right.damper += damping
        left.stopForce += stopForce
        right.stopForce += stopForce
    }

    const travelDifference = left.travel - right.travel
    if (tune.liveAxle) {
        const tilt = Math.atan2(travelDifference, tune.track)
        left.camber = tilt
        right.camber = tilt
    }

    const force = tune.antiRollRate * travelDifference
    left.antiRoll = force
    right.antiRoll = -force
}

export function measureSuspension(wheels: readonly Wheel[]) {
    measureAxle(wheels[0], wheels[1], front)
    measureAxle(wheels[2], wheels[3], rear)
}
