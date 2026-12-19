import { stepsPerSecond } from './clock'

export type TorqueSettings = {
    readonly gainPercent: number
    readonly smoothingPercent: number
}

export const defaultPreviewSettings: TorqueSettings = Object.freeze({ gainPercent: 100, smoothingPercent: 50 })
export const defaultSimulationSettings: TorqueSettings = Object.freeze({ gainPercent: 8, smoothingPercent: 0 })

export function validTorqueSettings(settings: TorqueSettings) {
    const { gainPercent, smoothingPercent } = settings
    return Number.isInteger(gainPercent) && gainPercent >= 1 && gainPercent <= 100 &&
        Number.isInteger(smoothingPercent) && smoothingPercent >= 0 && smoothingPercent <= 100
}

export function responseMs(smoothingPercent: number) {
    return smoothingPercent / 10
}

export function scaleTorque(rawNm: number, gainPercent: number) {
    return rawNm * (gainPercent / 100)
}

export function smoothTorque(targetNm: number, previousNm: number, smoothingPercent: number) {
    if (!smoothingPercent) return targetNm
    const weight = -Math.expm1(-1000 / stepsPerSecond / responseMs(smoothingPercent))
    return previousNm + (targetNm - previousNm) * weight
}
