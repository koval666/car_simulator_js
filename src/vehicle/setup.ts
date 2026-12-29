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

export type Electronics = Pick<VehicleSetup, 'abs' | 'tc' | 'tcStrength'>

export let defaultSetup: Readonly<VehicleSetup>
export let minimumColdPressure: number

export function refreshVehicleSetup() {
    defaultSetup = Object.freeze(vehicleProfile.setup)
    minimumColdPressure = Math.max(...[vehicleProfile.front, vehicleProfile.rear].map(({ tire }) => {
        const { compound, coldPressure } = tire
        const boundary = compound && compound.pressureRate > 0
            ? Math.max(0, coldPressure - tire.rate / compound.pressureRate) : 0
        const minimum = Math.min(coldPressure, Math.floor(boundary) + 1)
        return defaultSetup.pressure - (coldPressure - minimum)
    }))
}

refreshVehicleSetup()

export function normalizeElectronics({ abs, tc, tcStrength }: Electronics): Electronics {
    return { abs: !!vehicleProfile.brakes.abs && abs, tc: !!vehicleProfile.brakes.tc && tc, tcStrength }
}

export function normalizeSetup(setup: Partial<VehicleSetup>): VehicleSetup {
    const normalized = { ...defaultSetup, ...setup }
    normalized.pressure = Number.isFinite(normalized.pressure)
        ? Math.max(minimumColdPressure, normalized.pressure) : defaultSetup.pressure
    return { ...normalized, ...normalizeElectronics(normalized) }
}
