import { steeringAngle, type Wheel } from './contact'
import { coupe, hubs } from './coupe'
import type { Dynamics } from './dynamics'

const steeringLock = 2.5 * Math.PI
const leftLockTangent = Math.tan(steeringAngle(1, 0))
const centerLock = Math.atan(leftLockTangent / (1 - hubs[0][0] * leftLockTangent / coupe.wheelbase))

function wheelTorque(wheel: Wheel) {
    if (!wheel.load || !wheel.appliedLoad) return 0

    const forward = wheel.forward.row
    const left = wheel.left.row
    const dx = wheel.patch.arm.x - wheel.arm.x
    const dz = wheel.patch.arm.z - wheel.arm.z
    const forceX = wheel.fx * forward[0] + wheel.fy * left[0]
    const forceZ = wheel.fx * forward[2] + wheel.fy * left[2]
    const normalY = forward[2] * left[0] - forward[0] * left[2]
    const patchTorque = dz * forceX - dx * forceZ + wheel.patchMoment * normalY

    let trail = 0
    for (const part of wheel.traction) trail += Math.abs(part.x) * part.weight
    const grip = Math.max(0, 1 - wheel.utilization ** 2)
    const rolling = Math.tanh(wheel.omega * wheel.rollingRadius / .15)
    return patchTorque - wheel.fy * trail * grip * rolling * normalY
}

function wheelAngleDerivative(wheel: Wheel) {
    const s = Math.sin(wheel.steer)
    const c = Math.cos(wheel.steer)
    const offset = hubs[wheel.index][0] / coupe.wheelbase
    return ((c - offset * s) ** 2 + s ** 2) * centerLock / steeringLock
}

export function steeringTorque(car: Dynamics): number {
    const [left, right] = car.wheels
    return wheelTorque(left) * wheelAngleDerivative(left) + wheelTorque(right) * wheelAngleDerivative(right)
}
