import { selectedVehicle } from '../../vehicle/catalog'
import { readObject, trySaveJson } from '../../storage/preferences'

export function setupAssistSettings() {
    const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
    const autoShift = document.querySelector<HTMLInputElement>('#shift')!
    const steeringAssist = document.querySelector<HTMLInputElement>('#steering-assist')!
    const steeringGyro = document.querySelector<HTMLInputElement>('#steering-gyro')!
    const assistSettingsKey = 'car-simulator.assists.v1.' + selectedVehicle.id

    function restoreAssistSettings() {
        const saved = readObject(assistSettingsKey)
        if (typeof saved?.autoClutch === 'boolean') autoClutch.checked = saved.autoClutch
        if (typeof saved?.autoShift === 'boolean') autoShift.checked = saved.autoShift
        if (typeof saved?.steeringAssist === 'boolean') steeringAssist.checked = saved.steeringAssist
        if (typeof saved?.steeringGyro === 'boolean') steeringGyro.checked = saved.steeringGyro
    }

    function saveAssistSettings() {
        trySaveJson(assistSettingsKey, {
            autoClutch: autoClutch.checked,
            autoShift: autoShift.checked,
            steeringAssist: steeringAssist.checked,
            steeringGyro: steeringGyro.checked,
        })
    }

    restoreAssistSettings()
    autoClutch.addEventListener('change', saveAssistSettings)
    autoShift.addEventListener('change', saveAssistSettings)
    steeringAssist.addEventListener('change', saveAssistSettings)
    steeringGyro.addEventListener('change', saveAssistSettings)

    return { autoClutch, autoShift, steeringAssist, steeringGyro }
}
