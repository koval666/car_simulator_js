import { steeringAngle, type Wheel } from './contact'
import { coupe, hubs } from './coupe'

const steeringLock = 2.5 * Math.PI
const leftLockTangent = Math.tan(steeringAngle(1, 0))
const centerLock = Math.atan(leftLockTangent / (1 - hubs[0][0] * leftLockTangent / coupe.wheelbase))

export type WheelTorque = ReturnType<typeof wheelTorque>

function wheelTorque(wheel: Wheel) {
    const appliedContact = wheel.appliedLoad > 0
    const forward = wheel.forward.row
    const left = wheel.left.row
    const armXM = appliedContact ? wheel.patch.arm.x - wheel.arm.x : 0
    const armZM = appliedContact ? wheel.patch.arm.z - wheel.arm.z : 0
    const forceX = wheel.fx * forward[0] + wheel.fy * left[0]
    const forceZ = wheel.fx * forward[2] + wheel.fy * left[2]
    const normalY = forward[2] * left[0] - forward[0] * left[2]
    const ratio = wheelAngleDerivative(wheel)
    const forceContributionNm = (armZM * forceX - armXM * forceZ) * ratio
    const patchContributionNm = wheel.patchMoment * normalY * ratio
    return {
        steerRad: wheel.steer, steeringRateRadPerSec: wheel.steeringRate,
        appliedContact, appliedLoadN: wheel.appliedLoad, armXM, armZM,
        fxN: wheel.fx, fyN: wheel.fy, patchMomentNm: wheel.patchMoment,
        forceContributionNm, patchContributionNm,
        contributionNm: forceContributionNm + patchContributionNm,
    }
}

function wheelAngleDerivative(wheel: Wheel) {
    const s = Math.sin(wheel.steer)
    const c = Math.cos(wheel.steer)
    const offset = hubs[wheel.index][0] / coupe.wheelbase
    return ((c - offset * s) ** 2 + s ** 2) * centerLock / steeringLock
}

export function captureSteeringTorque(wheels: readonly Wheel[]) {
    const left = wheelTorque(wheels[0])
    const right = wheelTorque(wheels[1])
    return { left, right, totalNm: left.contributionNm + right.contributionNm }
}
