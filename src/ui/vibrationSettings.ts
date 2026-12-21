import type { Effect, VibrationSettings } from '../app/vibration'
import { readObject, trySaveJson } from '../storage/preferences'

const labels: Record<Effect, string> = {
    wall: 'Столкновения', suspension: 'Работа подвески', shift: 'Смена передачи',
    abs: 'Работа ABS', spin: 'Пробуксовка'
}

export function setupVibrationSettings() {
    if (!navigator.maxTouchPoints || typeof navigator.vibrate !== 'function') return
    const key = 'vibration.v1'
    const saved = readObject(key)
    const settings: VibrationSettings = {
        enabled: saved.enabled === true,
        intensity: typeof saved.intensity === 'number' && saved.intensity >= 25 && saved.intensity <= 100
            ? saved.intensity : 75,
        wall: true, suspension: saved.stop !== false, shift: true, abs: true, spin: false
    }
    const menu = document.querySelector<HTMLButtonElement>('#vibration-menu')!
    const panel = document.getElementById('vibration-settings')!
    const enabled = panel.querySelector<HTMLInputElement>('#vibration-enabled')!
    const slider = panel.querySelector<HTMLInputElement>('input[type=range]')!
    const effects = panel.querySelector('fieldset')!
    const preview = panel.querySelector('button')!

    function refresh() {
        effects.disabled = !settings.enabled
        const percent = settings.intensity + '%'
        panel.querySelector('output')!.value = percent
        menu.querySelector('small')!.textContent = settings.enabled ? percent : 'Выключен'
    }

    menu.hidden = false
    enabled.checked = settings.enabled
    enabled.onchange = () => {
        settings.enabled = enabled.checked
        if (!settings.enabled) navigator.vibrate(0)
        refresh()
    }
    slider.valueAsNumber = settings.intensity
    slider.oninput = () => {
        settings.intensity = slider.valueAsNumber
        refresh()
    }
    preview.onclick = () => navigator.vibrate(Math.round(settings.intensity * .8))
    for (const effect of Object.keys(labels) as Effect[]) {
        const label = document.createElement('label')
        const checkbox = document.createElement('input')
        checkbox.type = 'checkbox'
        const value = saved[effect]
        if (typeof value === 'boolean') settings[effect] = value
        checkbox.checked = settings[effect]
        checkbox.onchange = () => { settings[effect] = checkbox.checked }
        label.append(checkbox, labels[effect])
        effects.append(label)
    }
    panel.onchange = () => trySaveJson(key, settings)
    refresh()
    return settings
}
