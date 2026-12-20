import { centerSteeringAngle, type Wheel } from './contact'
import { coupe, hubs, steeringLock } from '../vehicle/coupe'

const centerAngleDerivative = centerSteeringAngle(1) / (steeringLock * Math.PI / 180)
const casterTangent = Math.tan(coupe.caster)

export type WheelTorque = ReturnType<typeof wheelTorque>

function wheelTorque(wheel: Wheel) {
    const appliedContact = wheel.appliedLoad > 0
    const armXM = appliedContact ? wheel.patch.arm.x - wheel.arm.x : 0
    const armZM = appliedContact ? wheel.patch.arm.z - wheel.arm.z : 0
    const mechanicalTrailM = appliedContact ? (wheel.arm.y - wheel.patch.arm.y) * casterTangent : 0

    const forward = wheel.forward.row
    const left = wheel.left.row
    const forceX = wheel.fx * forward[0] + wheel.fy * left[0]
    const forceY = wheel.fx * forward[1] + wheel.fy * left[1]
    const forceZ = wheel.fx * forward[2] + wheel.fy * left[2]
    const normalY = forward[2] * left[0] - forward[0] * left[2]
    const normalZ = forward[0] * left[1] - forward[1] * left[0]

    const ratio = wheelAngleDerivative(wheel) * coupe.steeringTorqueShare
    const casterContributionNm = (mechanicalTrailM * forceX + casterTangent * armXM * forceY) * ratio
    const forceContributionNm = (armZM * forceX - armXM * forceZ) * ratio + casterContributionNm
    const patchContributionNm = wheel.patchMoment * (normalY + casterTangent * normalZ) * ratio
    return {
        steerRad: wheel.steer, steeringRateRadPerSec: wheel.steeringRate,
        appliedContact, appliedLoadN: wheel.appliedLoad, armXM, armZM, mechanicalTrailM,
        fxN: wheel.fx, fyN: wheel.fy, patchMomentNm: wheel.patchMoment,
        casterContributionNm, forceContributionNm, patchContributionNm,
        contributionNm: forceContributionNm + patchContributionNm,
    }
}

function wheelAngleDerivative(wheel: Wheel) {
    const s = Math.sin(wheel.steer)
    const c = Math.cos(wheel.steer)
    const offset = hubs[wheel.index][0] / coupe.wheelbase
    return ((c - offset * s) ** 2 + s ** 2) * centerAngleDerivative
}

export function captureSteeringTorque(wheels: readonly Wheel[]) {
    const left = wheelTorque(wheels[0])
    const right = wheelTorque(wheels[1])
    return { left, right, totalNm: left.contributionNm + right.contributionNm }
}
