import { MathUtils } from 'three'
import { centerSteeringAngle } from '../physics/contact'
import { coupe, gravity, staticLoad } from '../vehicle/coupe'
import type { Dynamics } from '../physics/dynamics'

const frontLoad = 2 * staticLoad(true)
const rearLoad = 2 * staticLoad(false)
const fullLock = centerSteeringAngle(1)
const rearSlipThreshold = MathUtils.degToRad(9)

export class SteeringGyro {
    private correction = 0
    private response = 1

    get offset() { return this.correction }

    reset() {
        this.correction = 0
        this.response = 1
    }

    correct(steering: number, car: Dynamics, dt: number) {
        const { speed, wheels } = car
        const [frontLeft, frontRight, rearLeft, rearRight] = wheels
        const front = frontLeft.load + frontRight.load
        const rear = rearLeft.load + rearRight.load
        const support = Math.min(front / frontLoad, rear / rearLoad)
        const strength = MathUtils.smoothstep(speed, 4, 10) * MathUtils.smoothstep(support, .1, .5)

        let change = -this.correction
        if (strength > 0) {
            const yaw = car.angular.y
            const direction = Math.sign(yaw)
            const requestedYaw = speed * Math.tan(centerSteeringAngle(steering)) / coupe.wheelbase
            const allowedYaw = MathUtils.clamp(direction * requestedYaw, 0, 1.1 * gravity / speed)
            const excessYaw = direction * Math.max(0, Math.abs(yaw) - allowedYaw - .02)

            const slip = (rearLeft.load * rearLeft.slipAngle + rearRight.load * rearRight.slipAngle) / rear
            const excessSlip = Math.sign(slip) * Math.max(0, Math.abs(slip) - rearSlipThreshold)
            const angle = excessSlip - .17 * excessYaw
            const target = strength * MathUtils.clamp(angle / fullLock, -.85, .85)
            change = (target - this.correction) * (1 - Math.exp(-dt / .024))
        }

        this.response = Math.min(strength, this.response + dt / .18)
        const maxChange = MathUtils.lerp(2.5, 10, this.response ** 2) * dt
        this.correction += MathUtils.clamp(change, -maxChange, maxChange)
        return MathUtils.clamp(steering + this.correction, -1, 1)
    }
}
