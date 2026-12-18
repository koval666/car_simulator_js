export type DriveInput = {
    gear: number
    throttle: number
    clutch: number
    brake: number
    handbrake: number
}

export const wheelInertia = 1.3
const engineInertia = 0.22
const radiansPerRpm = Math.PI / 30
const idleRpm = 850
const clutchCapacity = 340
const finalDrive = 4.1
const gearRatios = [-3.438, 0, 3.626, 2.189, 1.541, 1.213, 1, 0.767]

const torqueCurve = [
    [350, 45],
    [850, 110],
    [2000, 195],
    [3700, 250],
    [5500, 235],
    [7000, 172000 / (7000 * radiansPerRpm)],
    [7400, 215]
]

function fullThrottleTorque(rpm: number) {
    for (let i = 1; i < torqueCurve.length; i++) {
        const [end, upper] = torqueCurve[i]
        if (rpm > end) continue
        const [start, lower] = torqueCurve[i - 1]
        return lower + (upper - lower) * (rpm - start) / (end - start)
    }
    return 0
}

export function brakeLimit(input: DriveInput, front: boolean) {
    const serviceTorque = 6000 * input.brake
    return front ? serviceTorque * 0.65 / 2 : serviceTorque * 0.35 / 2 + 1200 * input.handbrake
}

export class Powertrain {
    gear = 0
    omega = idleRpm * radiansPerRpm
    clutchSlip = 0
    private limiting = false
    private ratio = 0
    private dt = 0
    private maxImpulse = 0
    private impulse = 0

    get clutchTorque() {
        return this.dt > 0 ? this.impulse / this.dt : 0
    }

    private engineTorque(throttle: number) {
        const rpm = this.omega / radiansPerRpm
        if (rpm >= 7400) this.limiting = true
        if (rpm <= 7200) this.limiting = false

        const drag = -12 * Math.max(-1, Math.min(1, rpm / 350)) - 0.006 * rpm
        if (rpm < 350 || this.limiting) return drag

        const idleTorque = Math.max(drag, Math.min(80, 0.3 * (idleRpm - rpm)))
        return idleTorque + throttle * (fullThrottleTorque(rpm) - idleTorque)
    }

    begin(dt: number, input: DriveInput, speed: number) {
        const requested = input.gear
        const reverseAllowed = requested !== -1 || Math.abs(speed) <= 0.5
        const forwardAllowed = requested <= 0 || speed >= -0.5
        if (Number.isInteger(requested) && requested >= -1 && requested <= 6 && reverseAllowed && forwardAllowed) {
            this.gear = requested
        }

        this.ratio = gearRatios[this.gear + 1] * finalDrive
        this.omega += this.engineTorque(input.throttle) * dt / engineInertia
        this.dt = dt
        this.maxImpulse = clutchCapacity * (1 - input.clutch) * dt
        this.impulse = 0
        this.clutchSlip = 0
    }

    solveClutch(leftOmega: number, rightOmega: number) {
        if (this.ratio === 0) return 0

        const slip = this.omega - this.ratio * (leftOmega + rightOmega) / 2
        const inverseInertia = 1 / engineInertia + this.ratio ** 2 / (2 * wheelInertia)
        const target = this.impulse + slip / inverseInertia
        const total = Math.max(-this.maxImpulse, Math.min(this.maxImpulse, target))
        const delta = total - this.impulse
        this.impulse = total
        this.omega -= delta / engineInertia
        this.clutchSlip = slip - delta * inverseInertia
        return delta * this.ratio / 2
    }
}
