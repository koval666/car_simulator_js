import type { Wheel } from '../physics/contact'
import type { DriveInput } from '../physics/powertrain'
import type { VehicleSetup } from '../vehicle/setup'
import { vehicleProfile } from '../vehicle/coupe'

const { abs, tc } = vehicleProfile.brakes
const { frontShare } = vehicleProfile.transmission
const absInterval = abs ? 1 / abs.frequency : 0
const tcInterval = tc ? 1 / tc.frequency : 0

function adjust(limit: number, slip: number, target: number, dt: number) {
    const rate = Math.min(4, Math.max(-35, 90 * (target - slip)))
    return Math.max(0, Math.min(1, limit + dt * rate))
}

function drivenSlip(wheel: Wheel, direction: number) {
    const speed = Math.abs(wheel.omega) * wheel.rollingRadius
    return direction * wheel.slipRatio * Math.min(1, speed / 2)
}

export class SlipControl {
    private readonly brakes = [1, 1, 1, 1]
    private throttle = 1
    private absElapsed = 0
    private tcElapsed = 0
    absActive = false
    tcActive = false

    update(input: DriveInput,
        setup: VehicleSetup,
        wheels: Wheel[],
        speed: number,
        dt: number) {
        if (abs && setup.abs && input.brake > 0 && Math.abs(speed) > 1.5) {
            this.absElapsed += dt
            if (this.absElapsed >= absInterval) {
                this.absElapsed %= absInterval
                this.absActive = false
                for (const wheel of wheels) {
                    const i = wheel.index
                    const slip = -Math.sign(speed) * wheel.solvedSlipRatio
                    this.brakes[i] = adjust(this.brakes[i], slip, abs.slip, Math.max(dt, absInterval))
                    if (this.brakes[i] < 1) this.absActive = true
                }
            }
        } else {
            this.absElapsed = 0
            this.absActive = false
            this.brakes.fill(1)
        }

        if (tc && setup.tc && setup.tcStrength > 0 && input.throttle > 0 && input.gear && input.clutch < 1
            && Math.abs(speed) >= tc.minSpeed) {
            this.tcElapsed += dt
            if (this.tcElapsed >= tcInterval) {
                this.tcElapsed %= tcInterval
                const direction = Math.sign(input.gear)
                const front = frontShare > 0 ? Math.max(drivenSlip(wheels[0], direction), drivenSlip(wheels[1], direction)) : -Infinity
                const rear = frontShare < 1 ? Math.max(drivenSlip(wheels[2], direction), drivenSlip(wheels[3], direction)) : -Infinity
                const limit = adjust(this.throttle, Math.max(front, rear), tc.slip, Math.max(dt, tcInterval))
                this.throttle = Math.max(1 - setup.tcStrength, limit)
            }
        } else {
            this.tcElapsed = 0
            this.throttle = 1
        }
        this.tcActive = this.throttle < 1
        return input.throttle * this.throttle
    }

    serviceBrake(input: DriveInput, index: number) {
        return input.brake * this.brakes[index]
    }
}
