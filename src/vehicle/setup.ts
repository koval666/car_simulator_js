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

export function normalizeSetup(setup: Partial<VehicleSetup>): VehicleSetup {
    return { ...defaultSetup, ...setup }
}
