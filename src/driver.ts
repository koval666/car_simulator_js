import type { Command, Dynamics } from './dynamics'
import type { SteeringAssist } from './steeringAssist'

function approach(value: number, target: number, delta: number) {
    return value + Math.max(-delta, Math.min(delta, target - value))
}

const controls = new Set(['KeyW','KeyS','KeyA','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',
    'ShiftLeft','ShiftRight','Space','KeyQ','KeyE','KeyR','KeyN','KeyF'])

export function requestedGear(key: string | undefined, gear: number) {
    if (key === 'KeyQ') return Math.max(0, gear - 1)
    if (key === 'KeyE') return Math.min(6, gear + 1)
    if (key === 'KeyN') return 0
    if (key === 'KeyR') return -1
    if (key === 'KeyF') return 1
    return undefined
}

function keyboardSteering(current: number, turn: number, speed: number, dt: number) {
    if (!turn || current * turn < 0) return approach(current, 0, 3.2 * dt)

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

type Pedals = Omit<Command, 'gear' | 'startEngine'> & { requested?: number }

export class DriverAssists {
    autoShift = true
    autoClutch = true
    private engineStartRequested = false
    private neutralSelected = false
    private cooldown = 0
    private release = 1
    private upshift = false

    requestEngineStart() {
        this.engineStartRequested = true
    }

    cancelEngineStart() {
        this.engineStartRequested = false
    }

    command(dt: number, input: Pedals, car: Dynamics): Command {
        const { requested, steering, brake, throttle, handbrake, clutch } = input
        const rpm = car.drive.omega * 30 / Math.PI
        const current = car.drive.gear
        let gear = current
        this.cooldown = Math.max(0, this.cooldown - dt)
        if (requested !== undefined) {
            this.neutralSelected = requested === 0
            if (requested === 0 || (requested < 0 ? Math.abs(car.speed) <= .5 : car.speed >= -.5)) gear = requested
            this.cooldown = 1.2
        } else if (this.autoShift && !this.neutralSelected && !this.cooldown) {
            if (!current && throttle && car.speed >= -.5) gear = 1
            if (current > 0 && current < 6 && rpm > 6100 && throttle > .2 &&
                car.speed > [0, 12, 20, 29, 37, 45][current]) gear++
            if (current > 1 && car.speed < [0, 0, 6, 9, 12, 15, 19][current]) gear--
        }
        if (gear !== current) {
            this.upshift = current > 0 && gear > current
            this.cooldown = Math.max(this.upshift ? .5 : .45, this.cooldown)
            this.release = 1
        }
        const opening = gear === 0 ? 1 : Math.max(0, Math.min(1, (1600 - rpm) / 750))
        const restoring = this.autoShift && this.upshift && this.cooldown > 0
        this.release = Math.max(opening, this.release - (restoring ? 2 : 2.5) * dt)

        const recovery = restoring ? Math.max(0, 1 - this.release / .55) : 1
        const matching = restoring ? Math.max(0, 1 - Math.max(0, car.drive.clutchSlip) / 80) : 1
        const startEngine = this.engineStartRequested
        this.engineStartRequested = false
        return { gear, steering, startEngine, throttle: throttle * recovery * matching, brake, handbrake,
            clutch: this.autoClutch ? Math.max(clutch, this.release) : clutch }
    }
}
