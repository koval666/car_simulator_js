import type { VehicleProfile } from './profile'
import usdm from './profiles/usdm.json'
import lada2108 from './profiles/smp_lada2108_t1600.json'
import lada2101 from './profiles/smp_lada2101.json'
import drift from './profiles/smp_lada_vesta_drift.json'
import touring from './profiles/smp_lada_vesta_touring.json'
import formula4 from './profiles/smp_f4_gen2.json'
import bmw from './profiles/bmw.json'
import sodi from './profiles/sodi.json'
import gx390 from './profiles/gx390.json'

declare const __VEHICLE_PROFILE__: VehicleProfile | null
declare const __VEHICLE_HASH__: string
declare const __DEFAULT_VEHICLE_ID__: string
declare const __CATALOG_HASH__: string

export const gr86Usdm = usdm as unknown as VehicleProfile
const karts = [sodi, gx390]
export const sharedModels = new Map([[gx390.id, sodi.id]])
export const vehicleGroups: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['karting', new Set(karts.map(profile => profile.id))]
])

export function isKart(vehicleId: string) {
    return vehicleGroups.get('karting')!.has(vehicleId)
}

export const vehicles = [
    gr86Usdm, lada2108, lada2101, touring, drift, formula4, bmw, ...karts
] as unknown as readonly VehicleProfile[]
const local = typeof __VEHICLE_PROFILE__ === 'undefined' ? null : __VEHICLE_PROFILE__
const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : undefined
export const defaultKartTrack = 'elrio-samara'
const promos = new Map([
    ['elrio', { track: defaultKartTrack, vehicleId: sodi.id }],
    ['argamak', { track: 'argamak', vehicleId: gx390.id }]
])
export const activePromo = !local && query && !window.location.hash ? promos.get(query.get('promo') ?? '') : undefined
const requested = activePromo?.vehicleId ?? (query ? query.get('vehicle') : (globalThis as { name?: string }).name)
const defaultId = typeof __DEFAULT_VEHICLE_ID__ === 'undefined' ? gr86Usdm.id : __DEFAULT_VEHICLE_ID__
export let selectedVehicle = local ?? vehicles.find(profile => profile.id === requested)
    ?? vehicles.find(profile => profile.id === defaultId)!
export const catalogHash = typeof __CATALOG_HASH__ === 'undefined' ? 'development' : __CATALOG_HASH__
export let vehicleHash = local && typeof __VEHICLE_HASH__ !== 'undefined' ? __VEHICLE_HASH__ : selectedVehicle.revision

export function selectVehicle(profile: VehicleProfile) {
    selectedVehicle = profile
    vehicleHash = profile.revision
}

export function vehicleTitle(profile: VehicleProfile) {
    if (profile.id === bmw.id) return 'BMW M5 E60'
    return profile.name
}
