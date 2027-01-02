import { vehicleProfile } from './coupe'
import type { TireProfile } from './profile'

export type VehicleSetup = {
    differential: 'open' | 'torsen' | 'lsd' | 'locked'
    lsdPreload: number
    lsdDrive: number
    lsdCoast: number
    abs: boolean
    tc: boolean
    tcStrength: number
    pressure: number
    rearPressure?: number
}

export type Electronics = Pick<VehicleSetup, 'abs' | 'tc' | 'tcStrength'>

export let defaultSetup: Readonly<VehicleSetup>
export let minimumColdPressure: number
let minimumRearPressure: number

function pressureFloor({ compound, coldPressure, rate }: TireProfile) {
    const boundary = compound && compound.pressureRate > 0
        ? Math.max(0, coldPressure - rate / compound.pressureRate) : 0
    return Math.min(coldPressure, Math.floor(boundary) + 1)
}

export function refreshVehicleSetup() {
    defaultSetup = Object.freeze(vehicleProfile.setup)
    const { front, rear } = vehicleProfile
    minimumColdPressure = pressureFloor(front.tire)
    minimumRearPressure = pressureFloor(rear.tire)
    if (defaultSetup.rearPressure === undefined) {
        const offset = rear.tire.coldPressure - front.tire.coldPressure
        minimumColdPressure = Math.max(minimumColdPressure, minimumRearPressure - offset)
    }
}

refreshVehicleSetup()

export function normalizeElectronics({ abs, tc, tcStrength }: Electronics): Electronics {
    return { abs: !!vehicleProfile.brakes.abs && abs, tc: !!vehicleProfile.brakes.tc && tc, tcStrength }
}

export function normalizeSetup(setup: Partial<VehicleSetup>): VehicleSetup {
    const normalized = { ...defaultSetup, ...setup }
    normalized.pressure = Number.isFinite(normalized.pressure)
        ? Math.max(minimumColdPressure, normalized.pressure) : defaultSetup.pressure
    if (defaultSetup.rearPressure === undefined) {
        delete normalized.rearPressure
    } else {
        const rear = normalized.rearPressure
        normalized.rearPressure = rear !== undefined && Number.isFinite(rear)
            ? Math.max(minimumRearPressure, rear) : defaultSetup.rearPressure
    }
    return { ...normalized, ...normalizeElectronics(normalized) }
}
