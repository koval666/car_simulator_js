import { vehicleProfile } from '../vehicle/coupe'
import { prepareCurve } from '../vehicle/curve'
import { Driveline, prepareGear } from './driveline'
import type { Wheel } from './contact'

export type DriveInput = {
    gear: number
    startEngine?: boolean
    throttle: number
    clutch: number
    brake: number
    handbrake: number
}

const { engine, transmission, brakes } = vehicleProfile
const { inertia: engineInertia, ignitionRpm, starterTorque, torque: torqueCurve } = engine
const radiansPerRpm = Math.PI / 30
export const { idleRpm, revLimit } = engine
const { clutchCapacity, efficiency: transmissionEfficiency, engagementTime } = transmission
export const { finalDrive } = transmission
const gears = [transmission.reverse, 0, ...transmission.gearRatios].map(prepareGear)
export const topGear = transmission.gearRatios.length
export const directionSpeedLimit = 20 / 3.6
const coastTorque = engine.coast && prepareCurve(engine.coast)
const engineTorque = engine.coast && prepareCurve(torqueCurve)
const limitPeriod = engine.limiterHz ? 1 / engine.limiterHz : 0
const turbos = engine.turbos.map(turbo => ({
    ...turbo, limit: Math.min(turbo.maxBoost * turbo.adjustment, turbo.wastegate || turbo.maxBoost)
}))

function boostTarget(turbo: typeof turbos[number], rpm: number, throttle: number) {
    return turbo.limit * Math.max(0, Math.min(1, rpm / turbo.referenceRpm)) * throttle ** turbo.gamma
}

function ratioFor(gear: number) {
    return gears[gear + 1].ratio
}

export function coupledRpm(gear: number, axleOmega: number) {
    return axleOmega * ratioFor(gear) / radiansPerRpm
}

export function availableAxleTorque(gear: number, rpm: number, throttle: number) {
    const drag = engineDrag(rpm)
    let boost = 0
    for (const turbo of turbos) boost += boostTarget(turbo, rpm, throttle)
    return (drag + throttle * (fullThrottleTorque(rpm) * (1 + boost) - drag)) * ratioFor(gear) * transmissionEfficiency
}

function engineDrag(rpm: number) {
    if (coastTorque) return -Math.sign(rpm) * coastTorque(Math.abs(rpm))
    return -12 * Math.max(-1, Math.min(1, rpm / 350)) - 0.006 * rpm
}

function fullThrottleTorque(rpm: number) {
    if (engineTorque) return engineTorque(rpm)
    for (let i = 1; i < torqueCurve.length; i++) {
        const [end, upper] = torqueCurve[i]
        if (rpm > end) continue
        const [start, lower] = torqueCurve[i - 1]
        return lower + (upper - lower) * (rpm - start) / (end - start)
    }
    return 0
}

export function brakeLimit(brake: number, handbrake: number, front: boolean) {
    const serviceTorque = brakes.torque * brake
    return front ? serviceTorque * brakes.frontShare / 2
        : serviceTorque * (1 - brakes.frontShare) / 2 + brakes.handbrakePerWheel * handbrake
}

export class Powertrain {
    gear = 0
    omega = idleRpm * radiansPerRpm
    readonly driveline = new Driveline()
    private limiting = false
    private limitTime = 0
    private readonly pressures = new Float64Array(turbos.length)
    boost = 0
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
    private shiftTime = 0
    private shiftDuration = 0
    private delay = 0
    private upshift = false

    get stalled() {
        return !this.cranking && this.omega < ignitionRpm * radiansPerRpm
    }

    get shifting() {
        return this.shiftTime < this.shiftDuration
    }

    get canStartEngine() {
        return this.stalled && this.starterUnlocked
    }

    get axleTorque() {
        return this.driveline.axleTorque
    }

    get lockingTorque() {
        return this.driveline.lockingTorque
    }

    get clutchTorque() {
        return this.driveline.clutchTorque
    }

    get clutchSlip() {
        return this.driveline.clutchSlip
    }

    private updateBoost(rpm: number) {
        this.boost = 0
        for (let i = 0; i < turbos.length; i++) {
            const turbo = turbos[i]
            const target = this.firing ? boostTarget(turbo, rpm, this.throttle) : 0
            const difference = target - this.pressures[i]
            const lag = difference > 0 ? turbo.riseTime : turbo.fallTime
            this.pressures[i] += difference * (lag ? -Math.expm1(-this.dt / lag) : 1)
            this.boost += this.pressures[i]
        }
    }

    private updateEngineTorque(startEngine: boolean) {
        const rpm = this.omega / radiansPerRpm
        if (rpm >= revLimit && !this.limiting) {
            this.limiting = true
            this.limitTime = limitPeriod
        }
        if (rpm <= engine.resumeRpm && this.limitTime <= 0) this.limiting = false
        if (this.limitTime > 0) this.limitTime -= this.dt

        this.drag = engineDrag(rpm)
        this.cranking = this.starterUnlocked && rpm < ignitionRpm && (this.cranking || startEngine)
        this.firing = rpm >= ignitionRpm && !this.limiting
        if (turbos.length) this.updateBoost(rpm)
        if (!this.firing) {
            this.torque = this.drag + (this.cranking ? starterTorque : 0)
            this.load = 0
            return
        }

        const full = fullThrottleTorque(rpm) * (1 + this.boost)
        const idleTorque = Math.max(this.drag, Math.min(80, 0.3 * (idleRpm - rpm)))
        this.torque = idleTorque + this.throttle * (full - idleTorque)
        this.load = full > this.drag ? Math.max(0, Math.min(1, (this.torque - this.drag) / (full - this.drag))) : 0
    }

    begin(dt: number,
        input: DriveInput,
        speed: number,
        throttle: number,
        wheels: readonly Wheel[]) {
        this.dt = dt
        this.driveline.begin(wheels, dt)
        const requested = input.gear
        const reverseAllowed = requested !== -1 || Math.abs(speed) <= directionSpeedLimit
        const downshift = requested > 0 && requested < this.gear
        const forwardAllowed = requested <= 0 || downshift || speed >= -directionSpeedLimit
        const validGear = Number.isInteger(requested) && requested >= -1 && requested <= topGear
        this.shifted = requested !== this.gear && validGear && reverseAllowed && forwardAllowed
        if (this.shifted) {
            this.upshift = requested > this.gear
            this.delay = this.upshift ? transmission.upshiftDelay
                : Math.max(transmission.downshiftDelay, transmission.downshiftRelease ?? 0)
            this.shiftDuration = this.delay + engagementTime
            this.shiftTime = requested > 0 && this.gear > 0 ? 0 : this.shiftDuration
            this.gear = requested
        }

        this.ratio = ratioFor(this.gear)
        const phase = this.shifting ? Math.max(0, (this.shiftTime - this.delay) / engagementTime) : 1
        const engagement = phase * phase * (3 - 2 * phase)
        this.throttle = this.upshift ? throttle * engagement : throttle
        if (this.shifting) {
            if (this.upshift && this.shiftTime < transmission.cutoffTime) this.throttle = 0
            const blip = transmission.blip
            if (!this.upshift && blip && this.shiftTime < blip.end) {
                const rise = blip.rise ? this.shiftTime / blip.rise : 1
                const fall = (blip.end - this.shiftTime) / (blip.end - blip.hold)
                this.throttle = Math.max(this.throttle, blip.level * Math.min(1, rise, fall))
            }
            this.shiftTime = Math.min(this.shiftDuration, this.shiftTime + dt)
        }
        this.starterUnlocked = this.gear === 0 || input.clutch >= .95
        this.updateEngineTorque(!!input.startEngine)
        this.omega += this.torque * dt / engineInertia
        this.maxImpulse = clutchCapacity * Math.min(1 - input.clutch, engagement) * dt
    }

    solveClutch(wheels: readonly Wheel[]) {
        if (this.ratio === 0) return
        this.omega -= this.driveline.solveClutch(wheels, gears[this.gear + 1], this.omega, this.maxImpulse)
    }
}
