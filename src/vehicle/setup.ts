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

export const defaultSetup: Readonly<VehicleSetup> = Object.freeze({
    differential: 'torsen', lsdPreload: 15, lsdDrive: .22, lsdCoast: .07,
    abs: true, tc: false, tcStrength: 1, pressure: 230
})

export function normalizeSetup(setup: Partial<VehicleSetup>): VehicleSetup {
    return { ...defaultSetup, ...setup }
}
