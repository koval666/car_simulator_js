import type { Sound } from './sound'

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
    const button = document.querySelector<HTMLButtonElement>('#audio')!
    const dialog = document.querySelector<HTMLDialogElement>('#mixer')!
    const mute = dialog.querySelector<HTMLInputElement>('#mute')!
    const controls = dialog.querySelector('#channels')!
    const status = dialog.querySelector<HTMLElement>('#audio-status')!
    const diagnostics = dialog.querySelector<HTMLElement>('#audio-diagnostics')!
    const settings = readSettings()
    mute.checked = settings.muted

    function apply() {
        const levels = settings.levels.slice()
        if (settings.muted) levels[0] = 0
        sound.settings(levels)
        button.classList.toggle('silent', levels[0] === 0)
    }

    function save() {
        apply()
        try {
            localStorage.setItem(storageKey, JSON.stringify(settings))
        } catch {
            dialog.querySelector<HTMLElement>('#audio-storage')!.hidden = false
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

    async function enable() {
        try {
            await sound.enable()
            status.textContent = ''
        } catch {
            status.textContent = 'Звук не запустился. Нажмите ещё раз, чтобы повторить.'
        }
    }

    if (typeof AudioWorkletNode === 'undefined') {
        status.textContent = window.isSecureContext
            ? 'Браузер не поддерживает AudioWorklet. Игра продолжится без звука.'
            : 'Для звука откройте игру по HTTPS или на localhost.'
    } else {
        window.addEventListener('pointerdown', enable, true)
        window.addEventListener('pointerup', enable, true)
        window.addEventListener('keydown', event => {
            if (!event.repeat) void enable()
        }, true)
    }

    function showDiagnostics() {
        const data = sound.diagnostics
        if (!data) return
        diagnostics.textContent = [
            `Пик ${data.peak.toFixed(3)} · Моно ${data.monoPeak.toFixed(3)} · Ограничено ${data.limited}`,
            `Буфер ${data.bufferedMs.toFixed(0)} мс · Опустошений ${data.underruns} · Пропусков ${data.skipped}`
        ].join('\n')
    }

    button.onclick = () => {
        dialog.showModal()
        showDiagnostics()
        const timer = window.setInterval(showDiagnostics, 250)
        dialog.onclose = () => clearInterval(timer)
    }
    return { dialog }
}
