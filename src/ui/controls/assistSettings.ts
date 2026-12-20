export function setupAssistSettings() {
    const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
    const autoShift = document.querySelector<HTMLInputElement>('#shift')!
    const steeringAssist = document.querySelector<HTMLInputElement>('#steering-assist')!
    const steeringGyro = document.querySelector<HTMLInputElement>('#steering-gyro')!
    const assistSettingsKey = 'car-simulator.assists.v1'

    function restoreAssistSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(assistSettingsKey) ?? '{}')
            if (typeof saved?.autoClutch === 'boolean') autoClutch.checked = saved.autoClutch
            if (typeof saved?.autoShift === 'boolean') autoShift.checked = saved.autoShift
            if (typeof saved?.steeringAssist === 'boolean') steeringAssist.checked = saved.steeringAssist
            if (typeof saved?.steeringGyro === 'boolean') steeringGyro.checked = saved.steeringGyro
        } catch {}
    }

    function saveAssistSettings() {
        try {
            localStorage.setItem(assistSettingsKey, JSON.stringify({
                autoClutch: autoClutch.checked,
                autoShift: autoShift.checked,
                steeringAssist: steeringAssist.checked,
                steeringGyro: steeringGyro.checked,
            }))
        } catch {}
    }

    restoreAssistSettings()
    autoClutch.addEventListener('change', saveAssistSettings)
    autoShift.addEventListener('change', saveAssistSettings)
    steeringAssist.addEventListener('change', saveAssistSettings)
    steeringGyro.addEventListener('change', saveAssistSettings)

    return { autoClutch, autoShift, steeringAssist, steeringGyro }
}
