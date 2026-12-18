export type VehicleSetup = {
    differential: 'open' | 'lsd' | 'locked'
    abs: boolean
    tc: boolean
    pressure: number
}

export const defaultSetup: Readonly<VehicleSetup> = Object.freeze({
    differential: 'lsd', abs: true, tc: false, pressure: 230
})
