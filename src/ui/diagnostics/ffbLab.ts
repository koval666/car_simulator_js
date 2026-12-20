import { virtualWheelScenarios, type VirtualWheelScenario } from '../../ffb/diagnostics/virtualWheelScenarios'
import { simulationLimits } from '../../ffb/diagnostics/ffbSimulation'
import { chartSeconds } from '../../ffb/torqueAnalysis'
import { defaultSimulationSettings, scaleTorque, smoothTorque, type TorqueSettings } from '../../ffb/torqueSignal'
import './ffbLab.css'

declare const __GAME_VERSION__: string

const svg = 'http://www.w3.org/2000/svg'
const element = (id: string) => document.getElementById(id)!
const x = (ms: number, end: number) => 62 + 522 * ms / end
const y = (level: number, peak: number) => 70 - 55 * level / peak

function grid(peak: number, end: number) {
    const group = element('ffb-grid')
    group.replaceChildren()
    function label(left: number, top: number, value: string, anchor = 'middle') {
        const text = document.createElementNS(svg, 'text')
        text.setAttribute('x', String(left))
        text.setAttribute('y', String(top))
        text.setAttribute('text-anchor', anchor)
        text.textContent = value
        group.append(text)
    }

    for (const value of [peak, 0, -peak]) {
        const top = y(value, peak)
        const line = document.createElementNS(svg, 'line')
        line.setAttribute('x1', '62')
        line.setAttribute('x2', '584')
        line.setAttribute('y1', String(top))
        line.setAttribute('y2', String(top))
        group.append(line)
        label(53, top + 5, String(value), 'end')
    }
    for (let i = 0; i <= 4; i++) {
        const time = end * i / 4
        label(x(time, end), 150, String(time) + (i === 4 ? ' мс' : ''))
    }
}

function displayScenario({ points, assumptions, result, metrics }: VirtualWheelScenario) {
    element('ffb-assumptions').textContent = assumptions
    element('ffb-result').textContent = result
    const end = points[points.length - 1].timeMs
    const peak = Math.max(1, ...points.map(p => Math.max(Math.abs(p.output), Math.abs(p.magnitude))))
    grid(peak, end)
    function curve(field: 'magnitude' | 'output') {
        return points.map((p, i) => {
            const left = x(p.timeMs, end)
            const top = y(p[field], peak)
            return i === 0 ? `M${left} ${top}` : `H${left} V${top}`
        }).join(' ')
    }

    element('ffb-demand').setAttribute('d', curve('magnitude'))
    element('ffb-output').setAttribute('d', curve('output'))
    const events = element('ffb-events')
    const buttons = points.map((point, index) => {
        const button = document.createElement('button')
        button.textContent = point.timeMs + ' мс · ' + point.event
        button.onclick = () => selectPoint(index)
        return button
    })

    function selectPoint(index: number) {
        const point = points[index]
        for (const button of buttons) button.classList.toggle('active', button === buttons[index])
        const left = String(x(point.timeMs, end))
        const cursor = element('ffb-cursor')
        cursor.setAttribute('x1', left)
        cursor.setAttribute('x2', left)
        const state = !point.connected ? 'Нет связи' : point.playing ? 'Эффект активен' : 'Эффект остановлен'
        element('ffb-reading').textContent =
            `${point.timeMs} мс · ${state} · Задано ${point.magnitude} · Выход ${point.output}`
    }

    events.replaceChildren(...buttons)
    selectPoint(points.length - 1)
    const time = (value: number | null) => value === null ? '—' : value + ' мс'
    element('ffb-times').textContent = [
        'Потеря свежих данных · ' + time(metrics.t0),
        'Последний пакет · ' + time(metrics.tUSB),
        'Последняя принятая команда · ' + time(metrics.tA),
        'Завершение эффекта · ' + time(metrics.tE),
        'Момент на валу · нет измерения',
    ].join('\n')
}

type Signal = { raw: Float64Array, cursor: number }

function measureSignal({ raw, cursor }: Signal, settings: TorqueSettings, invert: boolean) {
    let samples = 0
    let clipped = 0
    let peakNm = 0
    let filtered = 0
    for (let i = 0; i < raw.length; i++) {
        const value = raw[(cursor + i) % raw.length]
        if (!Number.isFinite(value)) {
            filtered = 0
            continue
        }

        const scaled = scaleTorque(value, settings.gainPercent)
        filtered = smoothTorque(scaled, filtered, settings.smoothingPercent)
        samples++
        if (Math.abs(filtered) > simulationLimits.maxNm) clipped++
        if (Math.abs(filtered) > Math.abs(peakNm)) peakNm = filtered
    }
    return { samples, clipped, peakNm: invert ? -peakNm : peakNm }
}

function setupOutputPreview(readSignal: () => Signal | undefined) {
    const gain = document.querySelector<HTMLInputElement>('#ffb-gain')!
    const smoothing = document.querySelector<HTMLInputElement>('#ffb-smoothing')!
    const invert = document.querySelector<HTMLInputElement>('#ffb-invert')!
    gain.valueAsNumber = defaultSimulationSettings.gainPercent
    smoothing.valueAsNumber = defaultSimulationSettings.smoothingPercent
    element('ffb-window').textContent = String(chartSeconds)

    function update() {
        const gainPercent = gain.valueAsNumber
        const smoothingPercent = smoothing.valueAsNumber
        element('ffb-gain-value').textContent = gainPercent + '%'
        element('ffb-smoothing-value').textContent = smoothingPercent + '%'

        const signal = readSignal()
        const metrics = signal && measureSignal(signal, { gainPercent, smoothingPercent }, invert.checked)
        const peak = element('ffb-peak')
        const clipping = element('ffb-clipping')
        clipping.classList.toggle('active', !!metrics?.clipped)
        if (!metrics?.samples) {
            peak.textContent = 'Начните заезд и снова откройте виртуальную базу.'
            clipping.textContent = 'Клиппинг · нет данных'
            return
        }

        const { samples, clipped, peakNm } = metrics
        const limit = simulationLimits.maxNm
        const limited = Math.max(-limit, Math.min(limit, peakNm))
        peak.textContent = `Пик до ограничения · ${peakNm.toFixed(3)} Н·м · после · ${limited.toFixed(3)} Н·м`
        clipping.textContent = `Клиппинг за пределами ±${limit} Н·м · ${(100 * clipped / samples).toFixed(2)}% (${clipped} из ${samples})`
    }

    element('ffb-settings').oninput = update
    return update
}

export function setupFfbLab(readSignal: () => Signal | undefined) {
    const dialog = document.querySelector<HTMLDialogElement>('#ffb-lab')!
    const refreshSignal = setupOutputPreview(readSignal)
    const select = document.querySelector<HTMLSelectElement>('#ffb-case')!
    for (const scenario of virtualWheelScenarios) select.add(new Option(scenario.title, scenario.id))
    const display = () => displayScenario(virtualWheelScenarios[select.selectedIndex])
    select.onchange = display
    element('ffb-save').onclick = () => {
        const log = { gameVersion: __GAME_VERSION__, mode: 'virtual', hardwareWrites: 0, scenarios: virtualWheelScenarios }
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }))
        link.download = 'ffb-scenarios.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }

    function open() {
        display()
        refreshSignal()
        dialog.showModal()
        dialog.scrollTop = 0
    }

    return { dialog, open, refreshSignal }
}
