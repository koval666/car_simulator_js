import type { Wheel } from '../physics/contact'
import type { DriveInput } from '../physics/powertrain'
import type { VehicleSetup } from '../vehicle/setup'

function adjust(limit: number, slip: number, dt: number) {
    const rate = Math.min(4, Math.max(-35, 90 * (.15 - slip)))
    return Math.max(0, Math.min(1, limit + dt * rate))
}

function drivenSlip(wheel: Wheel, direction: number) {
    const speed = Math.abs(wheel.omega) * wheel.rollingRadius
    return direction * wheel.slipRatio * Math.min(1, speed / 2)
}

export class SlipControl {
    private readonly brakes = [1, 1, 1, 1]
    private throttle = 1
    absActive = false
    tcActive = false

    update(input: DriveInput,
        setup: VehicleSetup,
        wheels: Wheel[],
        speed: number,
        dt: number) {
        this.absActive = false
        const braking = setup.abs && input.brake > 0 && Math.abs(speed) > 1.5
        for (const wheel of wheels) {
            const i = wheel.index
            const slip = -Math.sign(speed) * wheel.solvedSlipRatio
            this.brakes[i] = braking ? adjust(this.brakes[i], slip, dt) : 1
            if (this.brakes[i] < 1) this.absActive = true
        }

        if (setup.tc && setup.tcStrength > 0 && input.throttle > 0 && input.gear && input.clutch < 1) {
            const direction = Math.sign(input.gear)
            const slip = Math.max(drivenSlip(wheels[2], direction), drivenSlip(wheels[3], direction))
            this.throttle = Math.max(1 - setup.tcStrength, adjust(this.throttle, slip, dt))
        } else {
            this.throttle = 1
        }
        this.tcActive = this.throttle < 1
        return input.throttle * this.throttle
    }

    serviceBrake(input: DriveInput, index: number) {
        return input.brake * this.brakes[index]
    }
}
