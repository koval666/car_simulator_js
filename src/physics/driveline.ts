import { vehicleProfile } from '../vehicle/coupe'
import type { DifferentialProfile } from '../vehicle/profile'
import type { VehicleSetup } from '../vehicle/setup'
import type { Wheel } from './contact'

const { transmission, engine } = vehicleProfile
const { frontShare, frontDifferential, centerDifferential, torsenBiasRatio, efficiency } = transmission
const rearShare = 1 - frontShare
const frontInertia = vehicleProfile.front.tire.inertia
const rearInertia = vehicleProfile.rear.tire.inertia
const carrierResponse = frontShare ** 2 / (2 * frontInertia) + rearShare ** 2 / (2 * rearInertia)
const centerResponse = 1 / (2 * frontInertia) + 1 / (2 * rearInertia)
const lockScale = transmission.lockBasis === 'difference' ? .5 : 1
const { clutchHalfTorqueSlip, automatic } = transmission
const clutchRange = automatic ? (automatic.maxClutchRpm - automatic.minClutchRpm) * Math.PI / 30 : 0
const lockStart = clutchHalfTorqueSlip && clutchRange
    ? Math.max(0, 1 - clutchHalfTorqueSlip / clutchRange) ** (automatic?.engagementExponent ?? 1)
    : 0

export function prepareGear(gearRatio: number) {
    const ratio = gearRatio * transmission.finalDrive
    const inertia = transmission.inertia * ratio ** 2
    const response = 1 / (1 + inertia * carrierResponse)
    const clutchResponse = 1 / engine.inertia + (frontShare === 0 && inertia === 0
        ? ratio ** 2 / (2 * rearInertia)
        : ratio ** 2 * carrierResponse * response)
    return { ratio, inertia, response, clutchResponse }
}

export function carrierSpeed(front: number, rear: number) {
    return frontShare * front + rearShare * rear
}

function shaftSpeed(wheels: readonly Wheel[]) {
    return carrierSpeed((wheels[0].omega + wheels[1].omega) / 2, (wheels[2].omega + wheels[3].omega) / 2)
}

function lockLimit(profile: DifferentialProfile, input: number, drive: boolean, dt: number) {
    const share = drive ? profile.drive : profile.coast
    return profile.preload * dt + share * Math.abs(input) * lockScale
}

function adjustableLimit(setup: VehicleSetup, input: number, drive: boolean, dt: number) {
    switch (setup.differential) {
        case 'open': return 0
        case 'locked': return Infinity
        case 'torsen': return Math.abs(input) * (torsenBiasRatio - 1) / (2 * (torsenBiasRatio + 1))
        case 'lsd': {
            const share = drive ? setup.lsdDrive : setup.lsdCoast
            return setup.lsdPreload * dt + share * Math.abs(input) * lockScale
        }
    }
}

function lockAxle(left: Wheel, right: Wheel, inertia: number, limit: number, previous: number) {
    const target = previous + (right.omega - left.omega) * inertia / 2
    const total = Math.max(-limit, Math.min(limit, target))
    const change = (total - previous) / inertia
    left.omega += change
    right.omega -= change
    return total
}

function accelerate(left: Wheel, right: Wheel, impulse: number, inertia: number) {
    const change = impulse / 2 / inertia
    left.omega += change
    right.omega += change
}

function slippingClutchImpulse(target: number, limit: number, response: number, halfTorqueSlip: number) {
    const freeSlip = Math.abs(target) * response
    const maxChange = limit * response
    const sum = freeSlip + maxChange + halfTorqueSlip
    const root = Math.sqrt((freeSlip + halfTorqueSlip - maxChange) ** 2 + 4 * halfTorqueSlip * maxChange)
    return Math.sign(target) * 2 * limit * freeSlip / (sum + root)
}

export class Driveline {
    private initialSpeed = 0
    private transmitted = 0
    private center = 0
    private front = 0
    private rear = 0
    private dt = 0
    private impulse = 0
    private slipWeight = 0
    clutchSlip = 0

    get clutchTorque() {
        return this.dt ? this.impulse / this.dt : 0
    }

    get axleTorque() {
        return this.dt ? this.transmitted / this.dt : 0
    }

    get lockingTorque() {
        return this.dt ? (frontShare === 1 ? this.front : this.rear) / this.dt : 0
    }

    begin(wheels: readonly Wheel[], dt: number, closure: number) {
        if (clutchHalfTorqueSlip) {
            const phase = Math.min(1, (1 - closure) / (1 - lockStart))
            this.slipWeight = phase * phase * (3 - 2 * phase)
        }
        this.dt = dt
        this.impulse = this.transmitted = this.center = this.front = this.rear = 0
        this.clutchSlip = 0
        if (transmission.inertia) this.initialSpeed = shaftSpeed(wheels)
    }

    solveClutch(wheels: readonly Wheel[],
        gear: ReturnType<typeof prepareGear>,
        omega: number,
        limit: number) {
        const { ratio, inertia, response, clutchResponse } = gear
        const speed = shaftSpeed(wheels)
        const reaction = inertia * (speed - this.initialSpeed)
        const freeChange = (this.impulse * ratio - this.transmitted - reaction) * response
        const slip = omega - ratio * (inertia ? speed + carrierResponse * freeChange : speed)
        const target = this.impulse + slip / clutchResponse
        const previous = this.impulse
        this.impulse = Math.max(-limit, Math.min(limit, target))
        if (clutchHalfTorqueSlip && this.slipWeight && limit) {
            const sliding = slippingClutchImpulse(target, limit, clutchResponse, clutchHalfTorqueSlip)
            this.impulse += (sliding - this.impulse) * this.slipWeight
        }
        const engineChange = (this.impulse - previous) / engine.inertia

        const input = this.impulse * ratio
        const drive = input * efficiency
        const coast = input / efficiency
        const stop = this.transmitted - (frontShare === 0 ? 2 * speed * rearInertia : speed / carrierResponse)
        const output = Math.max(Math.min(drive, coast), Math.min(Math.max(drive, coast), stop))
        const change = (output - this.transmitted - reaction) * response
        this.transmitted = inertia ? this.transmitted + change : output
        if (frontShare) accelerate(wheels[0], wheels[1], frontShare * change, frontInertia)
        if (rearShare) accelerate(wheels[2], wheels[3], rearShare * change, rearInertia)
        this.clutchSlip = frontShare === 0 && !inertia
            ? slip - engineChange - ratio * (change / 2) / rearInertia
            : omega - engineChange - ratio * shaftSpeed(wheels)
        return engineChange
    }

    solveDifferentials(wheels: readonly Wheel[], setup: VehicleSetup) {
        const drive = this.impulse >= 0
        if (frontShare && rearShare) {
            const limit = lockLimit(centerDifferential!, this.transmitted, drive, this.dt)
            const difference = (wheels[2].omega + wheels[3].omega - wheels[0].omega - wheels[1].omega) / 2
            const target = this.center + difference / centerResponse
            const total = Math.max(-limit, Math.min(limit, target))
            accelerate(wheels[0], wheels[1], total - this.center, frontInertia)
            accelerate(wheels[2], wheels[3], this.center - total, rearInertia)
            this.center = total
        }
        if (frontShare) {
            const input = frontShare * this.transmitted + this.center
            const limit = rearShare ? lockLimit(frontDifferential!, input, drive, this.dt)
                : adjustableLimit(setup, input, drive, this.dt)
            this.front = lockAxle(wheels[0], wheels[1], frontInertia, limit, this.front)
        }
        if (rearShare) {
            const input = rearShare * this.transmitted - this.center
            const limit = adjustableLimit(setup, input, drive, this.dt)
            this.rear = lockAxle(wheels[2], wheels[3], rearInertia, limit, this.rear)
        }
    }

    finish(wheels: readonly Wheel[]) {
        const front = (frontShare * this.transmitted + this.center) / this.dt / 2
        const rear = (rearShare * this.transmitted - this.center) / this.dt / 2
        wheels[0].driveTorque = front + this.front / this.dt
        wheels[1].driveTorque = front - this.front / this.dt
        wheels[2].driveTorque = rear + this.rear / this.dt
        wheels[3].driveTorque = rear - this.rear / this.dt
    }
}
