export type VehicleSetup = {
    differential: 'open' | 'lsd' | 'locked'
    abs: boolean
    tc: boolean
    pressure: number
}

export const defaultSetup: Readonly<VehicleSetup> = Object.freeze({
    differential: 'open', abs: false, tc: false, pressure: 230
})
