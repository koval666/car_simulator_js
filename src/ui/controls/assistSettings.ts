import { selectedVehicle } from '../../vehicle/catalog'
import { readObject, trySaveJson } from '../../storage/preferences'

export function setupAssistSettings() {
    const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
    const autoShift = document.querySelector<HTMLInputElement>('#shift')!
    const steeringAssist = document.querySelector<HTMLInputElement>('#steering-assist')!
    const steeringGyro = document.querySelector<HTMLInputElement>('#steering-gyro')!
    const assists = { autoClutch, autoShift, steeringAssist, steeringGyro }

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
        trySaveJson(assistSettingsKey(), {
            autoClutch: autoClutch.checked,
            autoShift: autoShift.checked,
            steeringAssist: steeringAssist.checked,
            steeringGyro: steeringGyro.checked,
        })
    }

    restoreAssistSettings()
    for (const input of Object.values(assists)) input.addEventListener('change', saveAssistSettings)

    return { ...assists, restoreAssistSettings }
}
