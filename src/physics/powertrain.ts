import type { VehicleSetup } from '../vehicle/setup'

export type DriveInput = {
    gear: number
    startEngine?: boolean
    throttle: number
    clutch: number
    brake: number
    handbrake: number
}

export const wheelInertia = 1.3
const engineInertia = 0.22
const radiansPerRpm = Math.PI / 30
export const idleRpm = 850
const ignitionRpm = 350
const starterTorque = 45
const clutchCapacity = 340
const transmissionEfficiency = .93
const torsenBiasRatio = 2
const shiftDelay = .045
const engagementTime = .27
const shiftDuration = shiftDelay + engagementTime
export const finalDrive = 4.1
const gearRatios = [-3.438, 0, 3.626, 2.189, 1.541, 1.213, 1, 0.767]
export const topGear = gearRatios.length - 2
export const revLimit = 7400
export const directionSpeedLimit = 20 / 3.6

function ratioFor(gear: number) {
    return gearRatios[gear + 1] * finalDrive
}

export function coupledRpm(gear: number, axleOmega: number) {
    return axleOmega * ratioFor(gear) / radiansPerRpm
}

export function availableAxleTorque(gear: number, rpm: number, throttle: number) {
    const drag = engineDrag(rpm)
    return (drag + throttle * (fullThrottleTorque(rpm) - drag)) * ratioFor(gear) * transmissionEfficiency
}

function engineDrag(rpm: number) {
    return -12 * Math.max(-1, Math.min(1, rpm / 350)) - 0.006 * rpm
}

const torqueCurve = [
    [350, 45],
    [850, 110],
    [2000, 195],
    [3700, 250],
    [5500, 235],
    [7000, 172000 / (7000 * radiansPerRpm)],
    [revLimit, 215]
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

export function brakeLimit(brake: number, handbrake: number, front: boolean) {
    const serviceTorque = 6000 * brake
    return front ? serviceTorque * 0.65 / 2 : serviceTorque * 0.35 / 2 + 1200 * handbrake
}

export class Powertrain {
    gear = 0
    omega = idleRpm * radiansPerRpm
    clutchSlip = 0
    private limiting = false
    ratio = 0
    shifted = false
    throttle = 0
    firing = false
    cranking = false
    private starterUnlocked = true
    load = 0
    torque = 0
    drag = 0
    private dt = 0
    private maxImpulse = 0
    private impulse = 0
    private axleImpulse = 0
    private lockingImpulse = 0
    private shiftTime = shiftDuration
    private upshift = false

    get stalled() {
        return !this.cranking && this.omega < ignitionRpm * radiansPerRpm
    }

    get shifting() {
        return this.shiftTime < shiftDuration
    }

    get canStartEngine() {
        return this.stalled && this.starterUnlocked
    }

    get axleTorque() {
        return this.dt > 0 ? this.axleImpulse / this.dt : 0
    }

    get lockingTorque() {
        return this.dt > 0 ? this.lockingImpulse / this.dt : 0
    }

    get clutchTorque() {
        return this.dt > 0 ? this.impulse / this.dt : 0
    }

    private updateEngineTorque(startEngine: boolean) {
        const rpm = this.omega / radiansPerRpm
        if (rpm >= revLimit) this.limiting = true
        if (rpm <= 7200) this.limiting = false

        this.drag = engineDrag(rpm)
        this.cranking = this.starterUnlocked && rpm < ignitionRpm && (this.cranking || startEngine)
        this.firing = rpm >= ignitionRpm && !this.limiting
        if (!this.firing) {
            this.torque = this.drag + (this.cranking ? starterTorque : 0)
            this.load = 0
            return
        }

        const full = fullThrottleTorque(rpm)
        const idleTorque = Math.max(this.drag, Math.min(80, 0.3 * (idleRpm - rpm)))
        this.torque = idleTorque + this.throttle * (full - idleTorque)
        this.load = full > this.drag ? Math.max(0, Math.min(1, (this.torque - this.drag) / (full - this.drag))) : 0
    }

    begin(dt: number, input: DriveInput, speed: number, throttle: number) {
        const requested = input.gear
        const reverseAllowed = requested !== -1 || Math.abs(speed) <= directionSpeedLimit
        const downshift = requested > 0 && requested < this.gear
        const forwardAllowed = requested <= 0 || downshift || speed >= -directionSpeedLimit
        const validGear = Number.isInteger(requested) && requested >= -1 && requested <= topGear
        this.shifted = requested !== this.gear && validGear && reverseAllowed && forwardAllowed
        if (this.shifted) {
            this.shiftTime = requested > 0 && this.gear > 0 ? 0 : shiftDuration
            this.upshift = requested > this.gear
            this.gear = requested
        }

        this.ratio = ratioFor(this.gear)
        const phase = Math.max(0, (this.shiftTime - shiftDelay) / engagementTime)
        const engagement = phase * phase * (3 - 2 * phase)
        this.shiftTime = Math.min(shiftDuration, this.shiftTime + dt)
        this.throttle = this.upshift ? throttle * engagement : throttle
        this.starterUnlocked = this.gear === 0 || input.clutch >= .95
        this.updateEngineTorque(!!input.startEngine)
        this.omega += this.torque * dt / engineInertia
        this.dt = dt
        this.maxImpulse = clutchCapacity * Math.min(1 - input.clutch, engagement) * dt
        this.lockingImpulse = 0
        this.impulse = 0
        this.axleImpulse = 0
        this.clutchSlip = 0
    }

    private lockingImpulseLimit(setup: VehicleSetup) {
        const axleImpulse = Math.abs(this.axleImpulse)
        switch (setup.differential) {
            case 'open': return 0
            case 'locked': return Infinity
            case 'torsen': return axleImpulse * (torsenBiasRatio - 1) / (2 * (torsenBiasRatio + 1))
            case 'lsd': {
                const factor = this.impulse >= 0 ? setup.lsdDrive : setup.lsdCoast
                return setup.lsdPreload * this.dt + factor * axleImpulse
            }
        }
    }

    solveDifferential(setup: VehicleSetup, leftOmega: number, rightOmega: number) {
        const target = this.lockingImpulse + (rightOmega - leftOmega) * wheelInertia / 2
        const limit = this.lockingImpulseLimit(setup)
        const total = Math.max(-limit, Math.min(limit, target))
        const delta = total - this.lockingImpulse
        this.lockingImpulse = total
        return delta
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

        const input = total * this.ratio
        const drive = input * transmissionEfficiency
        const coast = input / transmissionEfficiency
        const stop = this.axleImpulse - (leftOmega + rightOmega) * wheelInertia
        const output = Math.max(Math.min(drive, coast), Math.min(Math.max(drive, coast), stop))
        const wheelImpulse = (output - this.axleImpulse) / 2
        this.axleImpulse = output
        this.clutchSlip = slip - delta / engineInertia - this.ratio * wheelImpulse / wheelInertia
        return wheelImpulse
    }
}
