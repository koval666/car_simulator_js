import { MathUtils } from 'three'
import type { Command, Dynamics } from '../physics/dynamics'
import { availableAxleTorque, coupledRpm, directionSpeedLimit, idleRpm, revLimit, topGear } from '../physics/powertrain'
import { carrierSpeed } from '../physics/driveline'
import { isKart } from '../vehicle/catalog'
import { gravity, vehicleProfile } from '../vehicle/coupe'
import type { SteeringAssist } from '../assists/steeringAssist'
import { stepsPerSecond } from './clock'

const { transmission } = vehicleProfile
const { automatic, frontShare } = transmission

function approach(value: number, target: number, delta: number) {
    return value + Math.max(-delta, Math.min(delta, target - value))
}

const controls = new Set(['KeyW','KeyS','KeyA','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',
    'ShiftLeft','ShiftRight','Space','KeyQ','KeyE','KeyR','KeyN','KeyF'])

export function requestedGear(key: string | undefined, gear: number) {
    if (key === 'KeyQ') return Math.max(0, gear - 1)
    if (key === 'KeyE') return Math.min(topGear, gear + 1)
    if (key === 'KeyN') return 0
    if (key === 'KeyR') return -1
    if (key === 'KeyF') return 'drive' as const
    return undefined
}

export function canSelectDirection(speed: number, horizontalSpeed: number) {
    return Math.max(Math.abs(speed), horizontalSpeed) <= directionSpeedLimit
}

export function canSelectManualReverse(speed: number) {
    return Math.abs(speed) <= .5
}

function keyboardSteering(current: number, turn: number, speed: number, dt: number) {
    if (!turn) return approach(current, 0, 3.2 * dt)

    const kart = isKart(vehicleProfile.id)
    if (current * turn < 0) return approach(current, 0, (kart ? 7.2 : 3.2) * dt)

    if (kart) {
        const lowSpeed = 1 - MathUtils.smoothstep(Math.abs(speed) * 3.6, 20, 35)
        const rate = 1.6 * (1 + .7 * lowSpeed) / (1 + (speed / 10.5) ** 2)
        return approach(current, turn, rate * dt)
    }

    const initialRate = 1.6 / (1 + (speed / 8) ** 2)
    const rate = Math.min(1.6, initialRate + 3 * Math.abs(current))
    return approach(current, turn, rate * dt)
}

export class Keyboard {
    private readonly held = new Set<string>()
    private steering = 0
    private throttle = 0
    private brake = 0
    private clutch = 0
    private readonly selections: string[] = []

    press(code: string) {
        if (!controls.has(code)) return false
        if (['KeyQ','KeyE','KeyR','KeyN','KeyF'].includes(code)) this.selections.push(code)
        this.held.add(code)
        return true
    }

    release(code: string) {
        this.held.delete(code)
    }

    resetSteering() {
        this.steering = 0
    }

    clear() {
        this.held.clear()
        this.selections.length = 0
        this.resetSteering()
        this.throttle = this.brake = this.clutch = 0
    }

    sample(dt: number, car: Dynamics, offset: number, assist?: SteeringAssist) {
        const held = this.held
        const left = held.has('KeyA') || held.has('ArrowLeft')
        const right = held.has('KeyD') || held.has('ArrowRight')
        const gas = held.has('KeyW') || held.has('ArrowUp')
        const brake = held.has('KeyS') || held.has('ArrowDown')
        const clutch = held.has('ShiftLeft') || held.has('ShiftRight')
        const turn = Number(left) - Number(right)
        const next = keyboardSteering(this.steering, turn, car.speed, dt)
        if (assist && turn && turn * this.steering >= 0) {
            this.steering = assist.limit(next, car, dt, offset)
        } else {
            this.steering = next
            assist?.reset(next)
        }

        this.throttle = approach(this.throttle, Number(gas), dt * (gas ? 1.2 : 4))
        this.brake = approach(this.brake, Number(brake), dt * (brake ? 2 : 5))
        this.clutch = approach(this.clutch, Number(clutch), dt * (clutch ? 12 : 1.4))

        const key = this.selections.shift()
        const requested = requestedGear(key, car.drive.gear)
        return { steering: this.steering, throttle: this.throttle, brake: this.brake,
            handbrake: Number(held.has('Space')), clutch: this.clutch, requested }
    }
}

type Pedals = Omit<Command, 'gear' | 'startEngine'> & { requested?: ReturnType<typeof requestedGear> }

function axleSpeed(car: Dynamics, previousSpeed: number | undefined, dt: number) {
    const speed = Math.hypot(car.linear.x, car.linear.z)
    const acceleration = (speed - (previousSpeed ?? speed)) / dt
    const [fl, fr, rl, rr] = car.wheels
    const omega = carrierSpeed((fl.omega + fr.omega) / 2, (rl.omega + rr.omega) / 2)
    const frontRadius = (fl.rollingRadius + fr.rollingRadius) / 2
    const rearRadius = (rl.rollingRadius + rr.rollingRadius) / 2
    const road = carrierSpeed(car.speed / frontRadius, car.speed / rearRadius)
    const predicted = speed + .3 * Math.max(0, acceleration)
    const rolling = Math.max(Math.abs(road), carrierSpeed(predicted / frontRadius, predicted / rearRadius))
    const projected = Math.max(Math.abs(omega), rolling)
    const frontSlip = frontShare > 0 ? Math.max(Math.abs(fl.solvedSlipRatio), Math.abs(fr.solvedSlipRatio)) : 0
    const rearSlip = frontShare < 1 ? Math.max(Math.abs(rl.solvedSlipRatio), Math.abs(rr.solvedSlipRatio)) : 0
    const slip = Math.max(frontSlip, rearSlip)
    const grounded = (!frontShare || fl.load > 0 && fr.load > 0) && (frontShare === 1 || rl.load > 0 && rr.load > 0)
    const reliable = grounded && slip < .18 && Math.abs(omega - road) < Math.max(4, .15 * road)
    return { speed, omega, road, rolling, projected, reliable, grounded, slip }
}

type AxleSpeed = ReturnType<typeof axleSpeed>
type Shift = { gear: number, up: boolean, elapsed: number, blip: boolean }

function hasLaunchTorque(car: Dynamics) {
    const { drive, orientation, wheels } = car
    const direction = Math.sign(drive.gear)
    const torque = direction * drive.axleTorque
    if (torque >= 100) return true

    const [fl, fr, rl, rr] = wheels
    const forcePerTorque = frontShare * 2 / (fl.rollingRadius + fr.rollingRadius)
        + (1 - frontShare) * 2 / (rl.rollingRadius + rr.rollingRadius)
    const { x, y, z, w } = orientation
    const uphill = direction * 2 * (w * x - y * z)
    const requiredForce = vehicleProfile.body.mass * gravity * Math.max(.03, uphill)
    const sustainedTorque = drive.torque * Math.abs(drive.ratio) * transmission.efficiency
    return Math.min(torque, sustainedTorque) * forcePerTorque >= requiredForce
}

function needsAutomaticDownshift(rpm: number, lowerRpm: number) {
    const lowerGearCeiling = transmission.upshiftRpm * .95
    return rpm < transmission.downshiftRpm && lowerRpm < lowerGearCeiling
}

const firstKickdownRpm = 4800

function kickdown(current: number, axle: AxleSpeed, throttle: number, upshiftRpm: number) {
    const rpm = Math.max(idleRpm, coupledRpm(current, axle.projected))
    let best = current
    let required = availableAxleTorque(current, rpm, throttle) * (1.45 - .32 * throttle)
    const ceiling = upshiftRpm - 1150
    for (let gear = current - 1; gear > 0; gear--) {
        const projected = coupledRpm(gear, axle.projected)
        if (projected > ceiling || (gear === 1 && projected > firstKickdownRpm)) break

        const torque = availableAxleTorque(gear, Math.max(idleRpm, projected), throttle)
        if (torque > required) {
            best = gear
            required = torque
        }
    }
    return best
}

export class DriverAssists {
    autoShift = true
    autoClutch = true
    private engineStartRequested = false
    private neutralSelected = false
    private manualHold = 0
    private hold = 0
    private unloadTime = 0
    private selectionSteps = 0
    private unloading = false
    private braking = 0
    private lift = 0
    private demand = 0
    private recentThrottle = 0
    private previousSpeed?: number
    private release = 1
    private shift?: Shift
    private startBrake = .15
    private releasingStartBrake = false

    requestEngineStart() {
        this.engineStartRequested = true
    }

    cancelEngineStart() {
        this.engineStartRequested = false
    }

    private trySelectGear(requested: ReturnType<typeof requestedGear>, car: Dynamics, axle: AxleSpeed) {
        if (requested === undefined || requested === 0) return requested
        const gear = requested === 'drive' ? 1 : requested
        if (gear < 0 && !this.autoShift) return canSelectManualReverse(car.speed) ? gear : undefined

        const selector = this.autoShift && (requested === 'drive' || gear < 0 || car.drive.gear <= 0)
        if (!selector && car.speed >= 0) return gear
        if (!canSelectDirection(car.speed, axle.speed)) return undefined
        if (Math.abs(coupledRpm(gear, axle.omega)) >= revLimit - 650) return undefined
        return gear
    }

    private shouldUnload(gear: number, input: Pedals, axle: AxleSpeed) {
        return gear >= 3 && input.throttle >= .85 && !input.brake && !axle.reliable && this.unloadTime < .45 &&
            coupledRpm(1, axle.rolling) <= firstKickdownRpm && coupledRpm(1, axle.projected) > firstKickdownRpm
    }

    private sportGear(car: Dynamics, input: Pedals, axle: AxleSpeed) {
        const { gear } = car.drive
        const { throttle, brake } = input

        const rpm = coupledRpm(gear, axle.omega)
        if (automatic) {
            const limit = automatic.slipThreshold > 1 ? automatic.slipThreshold - 1 : automatic.slipThreshold
            if (gear < topGear && throttle > .08 && !brake && rpm >= transmission.upshiftRpm
                && axle.reliable && axle.slip < limit) {
                const nextRpm = coupledRpm(gear + 1, axle.road)
                const roadRpm = coupledRpm(gear, axle.road)
                if (!needsAutomaticDownshift(nextRpm, roadRpm)) return gear + 1
            }
            if (gear > 1 && !this.hold && needsAutomaticDownshift(rpm, coupledRpm(gear - 1, axle.projected))) {
                return gear - 1
            }
            return gear
        }
        const upshiftRpm = 3450 + (transmission.upshiftRpm - 3450) * throttle + 2200 * throttle * (1 - throttle)
        const nearLimit = rpm >= revLimit - 250 && axle.slip < .23 && coupledRpm(gear, axle.road) > 5600
        const cornering = Math.abs(input.steering) > .09 && throttle < .5
        const lifting = this.recentThrottle > throttle + .05
        const ready = axle.reliable && rpm >= upshiftRpm && !this.hold && !cornering && !lifting
        if (gear < topGear && throttle > .08 && !brake && (nearLimit || ready)) return gear + 1
        if (gear === 1 || this.hold) return gear

        if (this.shouldUnload(gear, input, axle)) return 'unload'

        const lowerRpm = coupledRpm(gear - 1, axle.projected)
        if (lowerRpm >= revLimit - 650) return gear
        if (!brake && (throttle >= .85 || (axle.reliable && this.demand >= .12))) {
            const best = kickdown(gear, axle, throttle, upshiftRpm)
            if (best !== gear) return best
        }
        if (!axle.reliable) return gear
        if (rpm < transmission.downshiftRpm) return gear - 1
        if (brake > .08) {
            const limit = gear === 2 ? 3300 : 5500
            return this.braking >= .12 && lowerRpm < limit ? gear - 1 : gear
        }
        if (this.lift >= .65 && rpm < 2100) return gear - 1
        return gear
    }

    private selectGear(car: Dynamics, input: Pedals, axle: AxleSpeed, requested: number | undefined) {
        const { gear, stalled, shifting } = car.drive
        if (!this.autoShift || stalled || requested !== undefined || (this.shift && this.shift.gear !== gear)) {
            this.shift = undefined
            this.hold = 0
        }
        if (requested !== undefined) {
            this.neutralSelected = requested === 0
            this.manualHold = 1.2
        }

        const enabled = this.autoShift && !this.neutralSelected && !this.manualHold && !stalled && !shifting && !this.shift
        if (!enabled || gear <= 0 || input.handbrake || !axle.grounded) {
            this.selectionSteps = 0
            this.unloading = false
            if (enabled && gear === 0 && input.throttle) {
                return car.speed < 0 ? this.trySelectGear('drive', car, axle) ?? 0 : 1
            }
            return requested ?? gear
        }

        if (!this.selectionSteps) {
            const selection = this.sportGear(car, input, axle)
            this.unloading = selection === 'unload'
            this.selectionSteps = stepsPerSecond / 50 - 1
            return selection
        }

        this.selectionSteps--
        if (this.unloading) this.unloading = this.shouldUnload(gear, input, axle)
        return this.unloading ? 'unload' : gear
    }

    command(dt: number, input: Pedals, car: Dynamics): Command {
        const { steering, brake, throttle, handbrake, clutch } = input
        const { drive } = car
        const rpm = drive.omega * 30 / Math.PI
        const current = drive.gear
        const axle = axleSpeed(car, this.previousSpeed, dt)
        this.previousSpeed = axle.speed
        const requested = this.trySelectGear(input.requested, car, axle)

        this.manualHold = Math.max(0, this.manualHold - dt)
        this.hold = Math.max(0, this.hold - dt)
        this.braking = brake > .08 ? this.braking + dt : 0
        this.lift = throttle <= .08 ? this.lift + dt : 0
        this.demand = throttle >= .45 && !brake ? this.demand + dt : 0
        this.recentThrottle = Math.max(throttle, this.recentThrottle - dt)

        const selection = this.selectGear(car, input, axle, requested)
        const gear = selection === 'unload' ? current : selection
        if (selection === 'unload') this.unloadTime += dt
        if (gear !== current || throttle < .85 || brake || handbrake || axle.reliable) this.unloadTime = 0

        if (gear !== current) {
            if (gear <= 0 || current <= 0 || !('shiftClutch' in transmission)) this.release = 1
            if (requested === undefined && current > 0) {
                this.shift = { gear, up: gear > current, elapsed: 0, blip: gear < current }
                this.hold = .55
            }
        }
        const min = automatic?.minClutchRpm ?? idleRpm
        const max = automatic?.maxClutchRpm ?? 1600
        const opening = gear === 0 || selection === 'unload' ? 1 : Math.max(0, Math.min(1, (max - rpm) / (max - min)))
        if (automatic?.engagementExponent !== undefined) {
            this.release = 1 - (1 - opening) ** automatic.engagementExponent
        } else {
            let rate = 2.5
            if (this.shift && !('shiftClutch' in transmission)) {
                rate = automatic ? 1 / transmission.engagementTime : this.shift.up ? 3.6 : 5
            }
            this.release = Math.max(opening, this.release - dt * rate)
        }
        const gas = this.shift ? this.shiftThrottle(this.shift, dt, input, drive, axle, rpm)
            : selection === 'unload' ? 0 : throttle
        const startEngine = this.engineStartRequested
        this.engineStartRequested = false
        const clutchPedal = this.autoClutch ? Math.max(clutch, this.release) : clutch
        const launching = this.startBrake > 0 && throttle > 0 && gear === current && clutchPedal < 1 &&
            hasLaunchTorque(car)
        return { gear, steering, startEngine, throttle: gas, handbrake, clutch: clutchPedal,
            brake: this.serviceBrake(dt, brake, launching) }
    }

    private serviceBrake(dt: number, pedal: number, launching: boolean) {
        if (pedal > 0) this.startBrake = 0
        if (!this.startBrake) return pedal

        if (launching) this.releasingStartBrake = true
        if (this.releasingStartBrake) this.startBrake = Math.max(0, this.startBrake - dt)
        return this.startBrake
    }

    private shiftThrottle(shift: Shift,
        dt: number,
        input: Pedals,
        drive: Dynamics['drive'],
        axle: AxleSpeed,
        rpm: number) {
        const engaged = drive.gear === shift.gear && !drive.shifting
        shift.elapsed += dt
        if (automatic) {
            if (shift.up && shift.elapsed <= automatic.cutoffTime) return 0
            if (engaged) this.shift = undefined
            return input.throttle
        }

        if (shift.up) {
            const slip = Math.max(0, drive.clutchSlip)
            if ((engaged && slip < 1) || shift.elapsed > .5) {
                this.shift = undefined
                return input.throttle
            }
            return input.throttle * Math.max(0, 1 - slip / 80)
        }

        const target = coupledRpm(shift.gear, axle.omega)
        const deficit = target - rpm
        if (shift.blip && axle.reliable && target < revLimit - 300 && deficit > 60 &&
            shift.elapsed < .45 && (this.autoClutch || input.clutch === 1)) {
            this.release = 1
            return Math.min(1, .22 + deficit / 450)
        }

        shift.blip = false
        if ((engaged && this.release < .05) || shift.elapsed > .7) {
            this.shift = undefined
        }
        return this.autoClutch ? input.throttle * (1 - this.release) : input.throttle
    }
}
