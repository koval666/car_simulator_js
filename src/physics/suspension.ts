import type { Wheel } from './contact'
import { coupe } from '../vehicle/coupe'

const front = { ...coupe.front, leverageGain: .75, camberGain: .45, antiRollRate: 7500 }
const rear = { ...coupe.rear, leverageGain: .95, camberGain: .65, antiRollRate: 4500 }

function measureWheel(wheel: Wheel, tune: typeof front | typeof rear, side: number) {
    const { travel, speed, preload } = wheel
    const ratio = 1 + tune.leverageGain * travel
    const stroke = travel * (1 + ratio) / 2
    const springRate = tune.rate - preload * tune.leverageGain
    wheel.spring = (preload + springRate * stroke) * ratio
    wheel.damper = tune.damping * speed * ratio ** 2
    wheel.camber = -side * tune.camberGain * travel

    const compression = Math.max(0, travel - (coupe.bump - .02))
    const extension = Math.max(0, -travel - (coupe.droop - .02))
    wheel.stopForce = 12e6 * (compression ** 2 - extension ** 2)
}

function measureAxle(left: Wheel, right: Wheel, tune: typeof front | typeof rear) {
    measureWheel(left, tune, -1)
    measureWheel(right, tune, 1)

    const force = tune.antiRollRate * (left.travel - right.travel)
    left.antiRoll = force
    right.antiRoll = -force
}

export function measureSuspension(wheels: readonly Wheel[]) {
    measureAxle(wheels[0], wheels[1], front)
    measureAxle(wheels[2], wheels[3], rear)
}
