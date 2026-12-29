import { MathUtils } from 'three'
import { isKart } from '../vehicle/catalog'
import { steeringAngle, type Wheel } from '../physics/contact'
import { staticLoad, vehicleProfile } from '../vehicle/coupe'
import type { Dynamics } from '../physics/dynamics'

const targetDemand = isKart(vehicleProfile.id) ? .9 : .8
const holdAngle = .0025
const approachAngle = .012
const frontLoad = 2 * staticLoad(true)
const unrestrictedAngle = steeringAngle(1, 0) + approachAngle
const noSupport = { angle: 0, change: 0, confidence: 0, countersteering: false }

function frontMargin(wheels: readonly Wheel[],
    requested: number,
    previous: number,
    offset: number) {
    const direction = Math.sign(requested)
    const current = MathUtils.clamp(previous + offset, -1, 1)
    const target = MathUtils.clamp(requested + offset, -1, 1)
    let support = 0
    let capacity = 0
    let weight = 0
    let margin = 0
    let change = 0
    let slip = 0
    for (let i = 0; i < 2; i++) {
        const wheel = wheels[i]
        const steer = direction * wheel.steer
        const reference = direction * steeringAngle(current, i, wheel.travel)
        const angleChange = direction * steeringAngle(target, i, wheel.travel) - reference
        for (let index = 0; index < wheel.traction.length; index++) {
            const part = wheel.traction[index]
            if (!part.capacity || !wheel.patch.samples[index].load) continue
            support += part.appliedLoad
            capacity += part.capacity

            const budget = Math.max(0, targetDemand ** 2 - part.longitudinalDemand ** 2)
            const confidence = budget / targetDemand ** 2
            const share = part.capacity * (.15 + .85 * confidence)
            const rolling = targetDemand * part.rollingAngleScale
            const combined = Math.sqrt(budget) * part.slipAngleScale
            const targetAngle = Math.atan(MathUtils.lerp(rolling, combined, confidence))
            slip += share * direction * part.slipAngle
            margin += share * (targetAngle + (steer - reference))
            change += share * angleChange
            weight += share
        }
    }

    if (!weight || support < .1 * frontLoad) return noSupport
    const confidence = MathUtils.smoothstep(support / frontLoad, .1, .5) * (.7 + .3 * weight / capacity)
    return { angle: (margin + slip) / weight, change: change / weight, confidence, countersteering: slip >= change }
}

export class SteeringAssist {
    private steering = 0
    private requested = 0
    private excessTime = 0
    private contact = 1

    reset(steering = 0) {
        this.steering = steering
        this.requested = steering
        this.excessTime = 0
        this.contact = 1
    }

    limit(requested: number, car: Dynamics, dt: number, offset: number) {
        const direction = Math.sign(requested)
        if (direction * this.requested < 0) this.reset()
        const current = Math.abs(this.steering)
        const target = Math.abs(requested)
        const limited = current < Math.abs(this.requested)
        const countersteering = direction * offset > .05 && direction * car.angular.y < 0
        if (!requested || countersteering || target < current || (car.speed <= 4 && !limited)) {
            this.reset(requested)
            return requested
        }

        const margin = car.speed > 4 ? frontMargin(car.wheels, requested, this.steering, offset) : noSupport
        this.contact = margin.confidence ? Math.min(1, this.contact + dt / .08) : 0
        const strength = MathUtils.smoothstep(car.speed, 4, 10) * margin.confidence * this.contact
        const available = MathUtils.lerp(unrestrictedAngle, margin.angle, strength)
        const reserve = available - margin.change
        this.excessTime = available < -holdAngle ? this.excessTime + dt : 0

        let next = target
        if (available <= holdAngle) {
            const rate = this.excessTime > .025 ? Math.min(.8, (-available - holdAngle) * 25) : 0
            next = Math.max(0, current - rate * dt)
        } else if (reserve < approachAngle && margin.change > 0) {
            const advance = Math.max(available - approachAngle, (available - holdAngle) * Math.min(1, dt * 25))
            next = current + (target - current) * Math.min(1, advance / margin.change)
        }

        if (limited && !margin.countersteering) next = Math.min(next, current + 1.6 * dt)
        this.requested = requested
        this.steering = direction * next
        return this.steering
    }
}
