import type { Dynamics } from '../../src/physics/dynamics'

export type GrState = Float64Array

const driveNumbers = [
    'gear', 'omega', 'clutchSlip', 'ratio', 'throttle', 'load', 'torque', 'drag',
    'dt', 'impulse', 'axleImpulse', 'lockingImpulse', 'shiftTime',
] as const
const driveFlags = ['limiting', 'shifted', 'firing', 'cranking', 'starterUnlocked', 'upshift'] as const
const wheelNumbers = [
    'travel', 'speed', 'steer', 'steeringRate', 'omega', 'spin', 'appliedLoad', 'slipRatio',
    'contactSpeed', 'rimSpeed', 'load', 'rollingRadius',
] as const
const torqueNumbers = [
    'steerRad', 'steeringRateRadPerSec', 'appliedLoadN', 'armXM', 'armZM', 'mechanicalTrailM',
    'fxN', 'fyN', 'patchMomentNm', 'casterContributionNm', 'forceContributionNm',
    'patchContributionNm', 'contributionNm',
] as const
const front = ['left', 'right'] as const

function allocate(car: Dynamics) {
    const body = 3 + 4 + 3 + 3 + 1 + 1 + 3
    const control = car.wheels.length + 3
    const drive = driveNumbers.length + driveFlags.length
    const torque = 1 + front.length * (torqueNumbers.length + 1)
    const wheels = car.wheels.reduce((sum, wheel) => sum + wheelNumbers.length + 5 + 3 * wheel.traction.length, 0)
    return new Float64Array(body + control + drive + torque + wheels)
}

export function grStateBytes(state: GrState) {
    return state.byteLength
}

export function captureGrState(car: Dynamics, reuse?: GrState): GrState {
    const data = reuse ?? allocate(car)
    car.center.toArray(data, 0)
    car.orientation.toArray(data, 3)
    car.linear.toArray(data, 7)
    car.angular.toArray(data, 10)
    let i = 13
    // Стенд сохраняет внутреннюю память решателя, не расширяя интерфейс игровой физики.
    data[i++] = Number(car['reverseOrder'])
    data[i++] = car['velocity'][2]
    car['normal'].toArray(data, i)
    i += 3

    const control = car['slipControl']
    for (const brake of control['brakes']) data[i++] = brake
    data[i++] = control['throttle']
    data[i++] = Number(control.absActive)
    data[i++] = Number(control.tcActive)
    for (const field of driveNumbers) data[i++] = car.drive[field]
    for (const field of driveFlags) data[i++] = Number(car.drive[field])

    data[i++] = car.steeringTorque.totalNm
    for (const side of front) {
        const torque = car.steeringTorque[side]
        data[i++] = Number(torque.appliedContact)
        for (const field of torqueNumbers) data[i++] = torque[field]
    }

    for (const wheel of car.wheels) {
        for (const field of wheelNumbers) data[i++] = wheel[field]
        data[i++] = wheel.forward.impulse
        data[i++] = wheel.left.impulse
        data[i++] = wheel.tire.temperature
        data[i++] = wheel.tire.pressure
        data[i++] = wheel.tire.wear
        for (const part of wheel.traction) {
            data[i++] = part.impulseX
            data[i++] = part.impulseY
            data[i++] = part.weight
        }
    }
    return data
}

export function restoreGrState(car: Dynamics, data: GrState) {
    car.center.fromArray(data, 0)
    car.orientation.fromArray(data, 3)
    car.linear.fromArray(data, 7)
    car.angular.fromArray(data, 10)
    let i = 13
    car['reverseOrder'] = !!data[i++]
    car['velocity'][2] = data[i++]
    car['normal'].fromArray(data, i)
    i += 3

    const control = car['slipControl']
    const brakes = control['brakes']
    for (let j = 0; j < brakes.length; j++) brakes[j] = data[i++]
    control['throttle'] = data[i++]
    control.absActive = !!data[i++]
    control.tcActive = !!data[i++]
    for (const field of driveNumbers) car.drive[field] = data[i++]
    for (const field of driveFlags) car.drive[field] = !!data[i++]

    car.steeringTorque.totalNm = data[i++]
    for (const side of front) {
        const torque = car.steeringTorque[side]
        torque.appliedContact = !!data[i++]
        for (const field of torqueNumbers) torque[field] = data[i++]
    }

    for (const wheel of car.wheels) {
        for (const field of wheelNumbers) wheel[field] = data[i++]
        wheel.forward.impulse = data[i++]
        wheel.left.impulse = data[i++]
        wheel.tire.temperature = data[i++]
        wheel.tire.pressure = data[i++]
        wheel.tire.wear = data[i++]
        for (const part of wheel.traction) {
            part.impulseX = data[i++]
            part.impulseY = data[i++]
            part.weight = data[i++]
        }
    }
}
