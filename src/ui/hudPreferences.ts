import { readObject, trySaveJson } from '../storage/preferences'

const element = (id: string) => document.getElementById(id)!

export function setupHudPreferences(scene: HTMLElement) {
    const key = 'hud.v2'
    const panel = element('hud-settings')
    const rows = panel.querySelectorAll<HTMLElement>('[data-hud]')
    const overrides: Record<string, boolean | undefined> = {}
    const saved = readObject(key)
    for (const row of rows) {
        const name = row.dataset.hud!
        const value = saved?.[name]
        if (typeof value === 'boolean') overrides[name] = value
    }

    function apply() {
        for (const row of rows) {
            const name = row.dataset.hud!
            const value = overrides[name]
            if (name !== 'keys' && name !== 'network') scene.classList.toggle('hide-' + name, value === false)
            const state = value === undefined ? row.dataset.default ?? 'auto' : value ? 'on' : 'off'
            row.querySelector<HTMLInputElement>('input[value=' + state + ']')!.checked = true
        }
        const count = Object.keys(overrides).length
        element('hud-menu').querySelector('small')!.textContent = count ? 'Вручную ' + count + ' из ' + rows.length : 'По умолчанию'
    }

    function save() {
        apply()
        trySaveJson(key, overrides)
    }

    for (const row of rows) {
        const group = document.createElement('div')
        const name = row.dataset.hud!
        const initial = row.dataset.default ?? 'auto'
        for (const [value, title] of [['auto', 'Авто'], ['on', 'Вкл'], ['off', 'Выкл']]) {
            if (value === 'auto' && initial !== 'auto') continue
            const label = document.createElement('label')
            const input = document.createElement('input')
            input.type = 'radio'
            input.name = name
            input.value = value
            input.onchange = () => {
                if (value === initial) delete overrides[name]
                else overrides[name] = value === 'on'
                save()
            }
            label.append(input, title)
            group.append(label)
        }
        row.append(group)
    }
    element('hud-reset').onclick = () => {
        for (const name of Object.keys(overrides)) delete overrides[name]
        save()
    }
    apply()
    return overrides
}
