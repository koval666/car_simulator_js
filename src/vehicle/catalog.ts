import type { VehicleProfile } from './profile'
import usdm from './profiles/usdm.json'
import formula from './profiles/formula.json'
import bmw from './profiles/bmw.json'
import sodi from './profiles/sodi.json'

declare const __VEHICLE_PROFILE__: VehicleProfile | null
declare const __VEHICLE_HASH__: string
declare const __CATALOG_HASH__: string

export const gr86Usdm = usdm as unknown as VehicleProfile
export const vehicles = [gr86Usdm, formula, bmw, sodi] as unknown as readonly VehicleProfile[]
const local = typeof __VEHICLE_PROFILE__ === 'undefined' ? null : __VEHICLE_PROFILE__
const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : undefined
export const elRioPromo = !local && query?.get('promo') === 'elrio' && !window.location.hash
const requested = elRioPromo ? sodi.id : query ? query.get('vehicle') : (globalThis as { name?: string }).name
export let selectedVehicle = local ?? vehicles.find(profile => profile.id === requested) ?? gr86Usdm
export const catalogHash = typeof __CATALOG_HASH__ === 'undefined' ? 'development' : __CATALOG_HASH__
export let vehicleHash = local && typeof __VEHICLE_HASH__ !== 'undefined' ? __VEHICLE_HASH__ : selectedVehicle.revision

export function selectVehicle(profile: VehicleProfile) {
    selectedVehicle = profile
    vehicleHash = profile.revision
}

export function vehicleTitle(profile: VehicleProfile) {
    if (profile.id === usdm.id) return 'Toyota GR86 USDM'
    if (profile.id === bmw.id) return 'BMW M5 E60'
    if (profile.id === sodi.id && profile.revision === sodi.revision) return 'Sodi RT10 GX270 · 68/23'
    return profile.name
}
