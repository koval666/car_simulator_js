import type { Sound } from '../audio/sound'

const storageKey = 'car-simulator.audio.v1'
const channels = [
    ['master', 'Общая'],
    ['engine', 'Двигатель'],
    ['tyres', 'Шины'],
    ['environment', 'Окружение'],
    ['impacts', 'Удары']
]

function readSettings() {
    const levels: number[] = channels.map(([name]) => name === 'master' ? .7 : 1)
    try {
        const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
        for (const index of levels.keys()) {
            const level = saved?.levels?.[index]
            if (typeof level === 'number' && level >= 0 && level <= 1) levels[index] = level
        }
        return { levels, muted: saved?.muted === true }
    } catch {
        return { levels, muted: false }
    }
}

function createChannel(name: string, title: string, level: number, change: (level: number) => void) {
    const row = document.createElement('label')
    const slider = document.createElement('input')
    slider.name = name
    slider.type = 'range'
    slider.max = '1'
    slider.step = '0.01'
    slider.valueAsNumber = level

    const value = document.createElement('output')
    value.value = Math.round(level * 100) + '%'
    slider.oninput = () => {
        value.value = Math.round(slider.valueAsNumber * 100) + '%'
        change(slider.valueAsNumber)
    }
    row.append(title, slider, value)
    return row
}

export function createMixer(sound: Sound) {
    const summary = document.querySelector<HTMLElement>('#audio small')!
    const panel = document.getElementById('mixer')!
    const mute = panel.querySelector<HTMLInputElement>('#mute')!
    const controls = panel.querySelector('#channels')!
    const status = panel.querySelector<HTMLElement>('#audio-status')!
    const diagnostics = panel.querySelector<HTMLElement>('#audio-diagnostics')!
    const settings = readSettings()
    mute.checked = settings.muted

    function apply() {
        const levels = settings.levels.slice()
        if (settings.muted) levels[0] = 0
        sound.settings(levels)
        summary.textContent = levels[0] === 0 ? 'Выключен' : 'Включён'
    }

    function save() {
        apply()
        try {
            localStorage.setItem(storageKey, JSON.stringify(settings))
        } catch {
            panel.querySelector<HTMLElement>('#audio-storage')!.hidden = false
        }
    }

    channels.forEach(([name, title], index) => {
        const row = createChannel(name, title, settings.levels[index], level => {
            settings.levels[index] = level
            save()
        })
        controls.append(row)
    })
    mute.onchange = () => {
        settings.muted = mute.checked
        save()
    }
    apply()

    if (typeof AudioContext === 'undefined') {
        status.textContent = 'Нет поддержки Web Audio. Откройте игру в обновлённом Chrome.'
    }

    function start() {
        if (typeof AudioContext === 'undefined') return

        sound.enable()
        window.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse') sound.enable()
        }, true)
        window.addEventListener('pointerup', () => sound.enable(), true)
        window.addEventListener('touchend', () => sound.enable(), { capture: true, passive: true })
        window.addEventListener('keydown', event => {
            if (!event.repeat) sound.enable()
        }, true)
        window.addEventListener('focus', () => sound.resume())
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) sound.resume()
        })
    }

    function showDiagnostics() {
        if (typeof AudioContext === 'undefined') return

        const { state, initialState, paused, mode, workletError } = sound.playback
        const data = sound.diagnostics
        if (sound.error) status.textContent = sound.error + '. Коснитесь экрана для повтора или откройте игру по HTTPS.'
        else if (state !== 'running') status.textContent = 'Браузер остановил звук. Коснитесь экрана для запуска.'
        else if (!data) status.textContent = 'Звук запускается…'
        else if (settings.muted) status.textContent = 'Снимите отметку отключения звука.'
        else if (!settings.levels[0] || !settings.levels.slice(1).some(Boolean)) status.textContent = 'Поднимите громкость в микшере.'
        else if (paused) status.textContent = 'Звук на паузе вместе с заездом. Продолжите заезд.'
        else status.textContent = ''

        const chrome = navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]
        diagnostics.textContent = [
            [chrome, location.protocol.slice(0, -1).toUpperCase(), mode].filter(Boolean).join(' · '),
            workletError,
            state && `AudioContext ${initialState} → ${state}`,
            'Вывод по умолчанию · Проверьте громкость медиа и Bluetooth.',
            data && `Пик ${data.peak.toFixed(3)} · Моно ${data.monoPeak.toFixed(3)} · Ограничено ${data.limited}`,
            data && `Буфер ${data.bufferedMs.toFixed(0)} мс · Опустошений ${data.underruns} · Пропусков ${data.skipped}`
        ].filter(Boolean).join('\n')
    }

    let timer: number | undefined
    function monitor(visible: boolean) {
        clearInterval(timer)
        if (!visible) return
        showDiagnostics()
        timer = window.setInterval(showDiagnostics, 250)
    }
    return { monitor, start }
}
