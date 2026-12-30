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

const { engine, transmission } = vehicleProfile
const { inertia: engineInertia, ignitionRpm, starterTorque, torque: torqueCurve } = engine
const radiansPerRpm = Math.PI / 30
export const { idleRpm, revLimit } = engine
const { clutchCapacity, efficiency: transmissionEfficiency } = transmission
export const { finalDrive } = transmission
const gears = [transmission.reverse, 0, ...transmission.gearRatios].map(prepareGear)
export const topGear = transmission.gearRatios.length
export const directionSpeedLimit = 20 / 3.6
const coastTorque = engine.coast && prepareCurve(engine.coast)
const engineTorque = engine.coast && prepareCurve(torqueCurve)
const torqueFraction = engine.throttleMap ? prepareCurve(engine.throttleMap) : (pedal: number) => pedal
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
    return (drag + torqueFraction(throttle) * (fullThrottleTorque(rpm) * (1 + boost) - drag)) * ratioFor(gear) * transmissionEfficiency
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

function prepareShift(up: boolean) {
    const delay = up ? transmission.upshiftDelay : transmission.downshiftDelay
    const cutoff = up ? transmission.cutoffTime : 0
    if ('shiftClutch' in transmission) {
        const release = up ? transmission.shiftClutch.up : transmission.shiftClutch.down
        const start = release?.start ?? delay
        const duration = release ? release.end - start : 0
        return { up, delay, start, duration, end: Math.max(delay, release?.end ?? 0), cutoff }
    }

    const start = up ? delay : Math.max(delay, transmission.downshiftRelease ?? 0)
    const duration = transmission.engagementTime
    const end = start + duration
    return { up, delay, start, duration, end, cutoff: Math.min(cutoff, end) }
}

const upshift = prepareShift(true)
const downshift = prepareShift(false)

function clutchEngagement(shift: typeof upshift, elapsed: number) {
    if (elapsed < shift.delay || elapsed < shift.start) return 0
    if (elapsed >= shift.end) return 1

    const phase = (elapsed - shift.start) / shift.duration
    return phase * phase * (3 - 2 * phase)
}

export class Powertrain {
    gear = 0
    omega = idleRpm * radiansPerRpm
    readonly driveline = new Driveline()
    private limiting = false
    private curveSteps = 0
    private sampledFullTorque = 0
    private limitTime = 0
    private readonly pressures = new Float64Array(turbos.length)
    private readonly boostTargets = new Float64Array(turbos.length)
    private boostSteps = 0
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
    private shiftDirection = 0

    get revLimiterActive() {
        return this.limiting
    }

    get stalled() {
        return !this.cranking && this.omega < ignitionRpm * radiansPerRpm
    }

    private get shift() {
        return this.shiftDirection > 0 ? upshift : this.shiftDirection < 0 ? downshift : undefined
    }

    get shifting() {
        const shift = this.shift
        return !!shift && this.shiftTime < shift.end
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
        const boosting = this.firing && this.throttle > 0
        if (boosting && (!this.boostSteps || this.shifted)) {
            for (let i = 0; i < turbos.length; i++) {
                this.boostTargets[i] = boostTarget(turbos[i], rpm, this.throttle)
            }
            this.boostSteps = 4
        }
        this.boostSteps = boosting ? this.boostSteps - 1 : 0

        this.boost = 0
        for (let i = 0; i < turbos.length; i++) {
            const turbo = turbos[i]
            const target = boosting ? this.boostTargets[i] : 0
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

        this.cranking = this.starterUnlocked && rpm < ignitionRpm && (this.cranking || startEngine)
        this.firing = rpm >= ignitionRpm && !this.limiting
        if (!this.firing || !this.curveSteps || this.shifted) {
            this.drag = engineDrag(rpm)
            if (this.firing) this.sampledFullTorque = fullThrottleTorque(rpm)
            this.curveSteps = this.firing ? 2 : 0
        }
        if (turbos.length) this.updateBoost(rpm)
        if (!this.firing) {
            this.torque = this.drag + (this.cranking ? starterTorque : 0)
            this.load = 0
            return
        }

        this.curveSteps--
        const full = this.sampledFullTorque * (1 + this.boost)
        const idleTorque = Math.max(this.drag, Math.min(80, 0.3 * (idleRpm - rpm)))
        this.torque = idleTorque + torqueFraction(this.throttle) * (full - idleTorque)
        this.load = full > this.drag ? Math.max(0, Math.min(1, (this.torque - this.drag) / (full - this.drag))) : 0
    }

    private applyShift(dt: number) {
        const shift = this.shift
        if (!shift) return 1

        const engagement = clutchEngagement(shift, this.shiftTime)
        if (shift.up) {
            if (this.shiftTime < shift.cutoff) this.throttle = 0
            else if (!('shiftClutch' in transmission)) this.throttle *= engagement
        } else {
            const blip = transmission.blip
            if (blip && this.shiftTime < blip.end) {
                const rise = blip.rise ? this.shiftTime / blip.rise : 1
                const fall = (blip.end - this.shiftTime) / (blip.end - blip.hold)
                this.throttle = Math.max(this.throttle, blip.level * Math.min(1, rise, fall))
            }
        }
        this.shiftTime += dt
        if (this.shiftTime >= shift.end && this.shiftTime >= shift.cutoff) this.shiftDirection = 0
        return engagement
    }

    begin(dt: number,
        input: DriveInput,
        speed: number,
        throttle: number,
        wheels: readonly Wheel[]) {
        this.dt = dt
        const requested = input.gear
        const reverseAllowed = requested !== -1 || Math.abs(speed) <= directionSpeedLimit
        const isDownshift = requested > 0 && requested < this.gear
        const forwardAllowed = requested <= 0 || isDownshift || speed >= -directionSpeedLimit
        const validGear = Number.isInteger(requested) && requested >= -1 && requested <= topGear
        this.shifted = requested !== this.gear && validGear && reverseAllowed && forwardAllowed
        if (this.shifted) {
            this.shiftDirection = requested > 0 && this.gear > 0 ? Math.sign(requested - this.gear) : 0
            this.shiftTime = 0
            this.gear = requested
        }

        this.ratio = ratioFor(this.gear)
        this.throttle = throttle
        const engagement = this.applyShift(dt)
        this.starterUnlocked = this.gear === 0 || input.clutch >= .95
        this.updateEngineTorque(!!input.startEngine)
        this.omega += this.torque * dt / engineInertia
        const closure = Math.min(1 - input.clutch, engagement)
        this.maxImpulse = clutchCapacity * closure * dt
        this.driveline.begin(wheels, dt, closure)
    }

    solveClutch(wheels: readonly Wheel[]) {
        if (this.ratio === 0) return
        this.omega -= this.driveline.solveClutch(wheels, gears[this.gear + 1], this.omega, this.maxImpulse)
    }
}
