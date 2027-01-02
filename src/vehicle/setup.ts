import { vehicleProfile } from './coupe'
import { isKart } from './catalog'
import { kPaPerPsi, type TireProfile } from './profile'

export type KartSetup = Readonly<{
    frontGrip: number
    rearGrip: number
    frontCamber: number
    rearCamber: number
    frontRoll: number
    rearRoll: number
    frontBias: number
}>

const degree = Math.PI / 180
const grip = { min: 80, max: 120, step: 1, scale: .01, unit: '%' }
const camber = { min: -3, max: 3, step: .1, scale: degree, unit: '°' }
const roll = { min: 0, max: 200, step: 5, scale: .01, unit: '%' }
export const kartAdjustments = {
    frontGrip: grip, rearGrip: grip, frontCamber: camber, rearCamber: camber,
    frontRoll: roll, rearRoll: roll, frontBias: { min: 20, max: 80, step: 1, scale: .01, unit: '%' }
}

export function sameKartSetup(a?: KartSetup, b?: KartSetup) {
    return a === b || !!a && !!b && (Object.keys(kartAdjustments) as (keyof KartSetup)[]).every(key => a[key] === b[key])
}

export function customGrip(kart?: KartSetup) {
    return !!kart && (kart.frontGrip !== 1 || kart.rearGrip !== 1)
}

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
    kart?: KartSetup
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
    const kart = isKart(vehicleProfile.id) ? Object.freeze({
        frontGrip: 1.2, rearGrip: 1, frontCamber: 0, rearCamber: 0,
        frontRoll: 1, rearRoll: 1, frontBias: vehicleProfile.brakes.frontShare
    }) : undefined
    defaultSetup = Object.freeze(kart ? {
        ...vehicleProfile.setup, pressure: 16 * kPaPerPsi, rearPressure: 7 * kPaPerPsi, kart
    } : vehicleProfile.setup)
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
    if (defaultSetup.kart) {
        const kart = { ...defaultSetup.kart }
        for (const key of Object.keys(kartAdjustments) as (keyof KartSetup)[]) {
            const value = setup.kart?.[key]
            if (value === undefined || !Number.isFinite(value)) continue
            const { min, max, scale } = kartAdjustments[key]
            kart[key] = Math.max(min * scale, Math.min(max * scale, value))
        }
        normalized.kart = Object.freeze(kart)
    } else {
        delete normalized.kart
    }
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
