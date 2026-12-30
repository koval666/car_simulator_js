import { selectedVehicle } from '../../vehicle/catalog'
import { readObject, trySaveJson } from '../../storage/preferences'

export function setupAssistSettings() {
    const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
    const autoShift = document.querySelector<HTMLInputElement>('#shift')!
    const steeringAssist = document.querySelector<HTMLInputElement>('#steering-assist')!
    const steeringGyro = document.querySelector<HTMLInputElement>('#steering-gyro')!
    const touchSmoothing = document.querySelector<HTMLInputElement>('#touch-smoothing')!
    const assists = { autoClutch, autoShift, steeringAssist, steeringGyro, touchSmoothing }

    function assistSettingsKey() {
        return 'car-simulator.assists.v1.' + selectedVehicle.id
    }

    function restoreAssistSettings() {
        const saved = readObject(assistSettingsKey())
        for (const [key, input] of Object.entries(assists)) {
            const value = saved?.[key]
            input.checked = typeof value === 'boolean' ? value : input.defaultChecked
        }
    }

    function saveAssistSettings() {
        const values = Object.entries(assists).map(([key, input]) => [key, input.checked])
        trySaveJson(assistSettingsKey(), Object.fromEntries(values))
    }

    restoreAssistSettings()
    for (const input of Object.values(assists)) input.addEventListener('change', saveAssistSettings)

    return { ...assists, restoreAssistSettings }
}
