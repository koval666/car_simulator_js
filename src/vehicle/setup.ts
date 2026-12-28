import { vehicleProfile } from './coupe'

export type VehicleSetup = {
    differential: 'open' | 'torsen' | 'lsd' | 'locked'
    lsdPreload: number
    lsdDrive: number
    lsdCoast: number
    abs: boolean
    tc: boolean
    tcStrength: number
    pressure: number
}

export const defaultSetup: Readonly<VehicleSetup> = Object.freeze(vehicleProfile.setup)

export const minimumColdPressure = Math.max(...[vehicleProfile.front, vehicleProfile.rear].map(({ tire }) => {
    const { compound, coldPressure } = tire
    const boundary = compound && compound.pressureRate > 0
        ? Math.max(0, compound.referencePressure - tire.rate / compound.pressureRate) : 0
    const minimum = Math.min(coldPressure, Math.floor(boundary) + 1)
    return defaultSetup.pressure - (coldPressure - minimum)
}))

export function normalizeSetup(setup: Partial<VehicleSetup>): VehicleSetup {
    const normalized = { ...defaultSetup, ...setup }
    normalized.pressure = Number.isFinite(normalized.pressure)
        ? Math.max(minimumColdPressure, normalized.pressure) : defaultSetup.pressure
    if (!vehicleProfile.brakes.abs) normalized.abs = false
    if (!vehicleProfile.brakes.tc) normalized.tc = false
    return normalized
}
