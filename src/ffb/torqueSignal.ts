import { stepsPerSecond } from '../simulation/clock'

export type TorqueSettings = {
    readonly gainPercent: number
    readonly smoothingPercent: number
}

export type SimulationSettings = TorqueSettings & {
    readonly parkedPercent: number
    readonly fullForceKmh: number
}

export const defaultPreviewSettings: TorqueSettings = Object.freeze({ gainPercent: 100, smoothingPercent: 50 })
export const defaultSimulationSettings: SimulationSettings = Object.freeze({
    gainPercent: 8, smoothingPercent: 0, parkedPercent: 33, fullForceKmh: 3,
})

export function validTorqueSettings(settings: TorqueSettings) {
    const { gainPercent, smoothingPercent } = settings
    return Number.isInteger(gainPercent) && gainPercent >= 1 && gainPercent <= 100 &&
        Number.isInteger(smoothingPercent) && smoothingPercent >= 0 && smoothingPercent <= 100
}

export function validSimulationSettings(settings: SimulationSettings) {
    const { parkedPercent, fullForceKmh } = settings
    return validTorqueSettings(settings) &&
        Number.isInteger(parkedPercent) && parkedPercent >= 0 && parkedPercent <= 100 &&
        Number.isInteger(fullForceKmh) && fullForceKmh >= 0 && fullForceKmh <= 20
}

export function responseMs(smoothingPercent: number) {
    return smoothingPercent / 10
}

export function scaleTorque(rawNm: number, gainPercent: number) {
    return rawNm * (gainPercent / 100)
}

export function lowSpeedFactor(groundSpeedMps: number, settings: SimulationSettings) {
    const fullForceMps = settings.fullForceKmh / 3.6
    const speed = Math.abs(groundSpeedMps)
    if (!fullForceMps || speed >= fullForceMps) return 1

    const parked = settings.parkedPercent / 100
    return parked + (1 - parked) * (speed / fullForceMps)
}

export function smoothTorque(targetNm: number, previousNm: number, smoothingPercent: number) {
    return filterTorque(targetNm, previousNm, responseMs(smoothingPercent), 1000 / stepsPerSecond)
}

export function filterTorque(targetNm: number, previousNm: number, timeConstantMs: number, elapsedMs: number) {
    if (!timeConstantMs) return targetNm
    const weight = -Math.expm1(-elapsedMs / timeConstantMs)
    return previousNm + (targetNm - previousNm) * weight
}
