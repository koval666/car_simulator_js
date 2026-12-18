import { FfbSimulation, simulationLimits } from './ffbSimulation'
import { stepsPerSecond } from './clock'
import type { Dynamics } from './dynamics'
import { steeringTorque } from './steeringTorque'

function slider(name: string, max: number, initial: number) {
    const row = document.createElement('label')
    const caption = document.createElement('span')
    const input = document.createElement('input')
    input.type = 'range'
    input.min = '0'
    input.max = String(max)
    input.valueAsNumber = initial
    input.name = name
    input.style.cssText = 'display:block;width:100%;margin:4px 0 10px'
    row.append(caption,input)
    return { row, caption, input }
}

export function createTorqueMonitor(restriction: () => string | undefined) {
    const simulation = new FfbSimulation(restriction)
    const panel = document.createElement('div')
    const label = document.createElement('div')
    const calculated = document.createElement('span')
    calculated.style.color = '#65f1fa'
    const result = document.createElement('span')
    result.style.color = '#ffb157'
    const limitedLabel = document.createElement('span')
    limitedLabel.style.color = '#87ee99'
    const commandLabel = document.createElement('span')
    commandLabel.style.color = '#ca9fff'
    label.append('Руль · 3 с · Н·м\n',calculated,' · ',result,'\n',limitedLabel,' · ',commandLabel)
    const chart = document.createElement('canvas')
    chart.width = 540
    chart.height = 130
    chart.style.cssText = 'width:100%;height:auto;grid-area:auto'
    const context = chart.getContext('2d')!
    const rates = document.createElement('div')
    panel.style.cssText = 'font:12px/1.5 monospace;margin-top:12px;white-space:pre-line'
    const smoothing = slider('smoothing',100,50)
    const peakLimit = slider('peakLimit',25,0)
    const controls = document.createElement('div')
    controls.className = 'actions'
    const action = document.createElement('button')
    const download = document.createElement('button')
    download.textContent = 'Журнал JSON'
    download.onclick = downloadLog
    action.onclick = () => {
        if (simulation.state === 'Включено' || simulation.state === 'Проверка') stop('Остановлено вручную')
        else if (simulation.state === 'Готово') simulation.start()
        else void simulation.prepare()
    }
    controls.append(action,download)
    const status = document.createElement('div')
    status.style.marginBlock = '8px'
    panel.append(label,chart,smoothing.row,peakLimit.row,rates,status,controls)

    const raw = new Float64Array(stepsPerSecond * 3)
    const preview = new Float64Array(raw.length)
    const limited = new Float64Array(raw.length).fill(NaN)
    const sent = new Float64Array(raw.length).fill(NaN)
    const times = new Float64Array(raw.length)
    let count = 0
    let cursor = 0
    let filtered = 0
    let delta = Infinity
    let limit = Infinity
    let start = 0
    let steps = 0
    let polls = 0
    let physicsHz = 0
    let pollingHz = 0
    let lastDraw = -Infinity

    function filter(value: number) {
        const target = Math.max(-limit, Math.min(limit,value))
        if (delta === Infinity) return target
        return filtered + Math.max(-delta,Math.min(delta,target-filtered))
    }

    function configure() {
        const amount = smoothing.input.valueAsNumber
        const rate = amount ? 30 * (110-amount) / (1.2*amount) : Infinity
        delta = rate / stepsPerSecond
        limit = peakLimit.input.valueAsNumber || Infinity
        smoothing.caption.textContent = 'Предпросмотр · сглаживание ' + amount + '%' +
            (amount ? ' · ' + rate.toFixed(1) + ' Н·м/с' : ' · выкл.')
        peakLimit.caption.textContent = 'Предел предпросмотра · ' + (limit === Infinity ? 'выкл.' : limit + ' Н·м')
        filtered = 0
        for (let i = 0; i < raw.length; i++) {
            const index = (cursor+i)%raw.length
            filtered = filter(raw[index])
            preview[index] = filtered
        }
        lastDraw = -Infinity
    }
    smoothing.input.oninput = peakLimit.input.oninput = configure
    configure()

    function stop(reason: string) {
        simulation.stop(reason)
        lastDraw = -Infinity
    }

    function reset() {
        stop('Сброс')
        raw.fill(0)
        preview.fill(0)
        limited.fill(NaN)
        sent.fill(NaN)
        start = steps = polls = filtered = cursor = count = physicsHz = pollingHz = 0
    }

    function sample(car: Dynamics) {
        const torque = steeringTorque(car)
        const now = performance.now()
        simulation.sample(torque, now)
        times[cursor] = now
        raw[cursor] = Number.isFinite(torque) ? torque : 0
        filtered = filter(raw[cursor])
        preview[cursor] = filtered
        const command = simulation.command
        limited[cursor] = simulation.limitedNm ?? NaN
        sent[cursor] = command ? command.logical / simulationLimits.unitsPerNm : NaN
        cursor = (cursor+1) % raw.length
        count = Math.min(count+1,raw.length)
        steps++
    }

    function downloadLog() {
        const samples = Array.from({ length: count }, (_, i) => {
            const index = (cursor+raw.length-count+i) % raw.length
            return {
                atMs: times[index], rawNm: raw[index], previewNm: preview[index],
                limitedNm: limited[index], sentNm: sent[index],
            }
        })
        const log = {
            physicsHz, pollingHz, smoothingPercent: smoothing.input.valueAsNumber,
            previewLimitNm: limit, samples, simulation: simulation.snapshot(),
        }
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(log)], { type: 'application/json' }))
        link.download = 'ffb-memory.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href),1000)
    }

    function plot(data: Float64Array, color: string, scale: number) {
        context.beginPath()
        context.strokeStyle = color
        let gap = true
        for (let i = 0; i < data.length; i++) {
            const value = data[(i+cursor)%data.length]
            if (!Number.isFinite(value)) gap = true
            else {
                if (gap) context.moveTo(i*.5,65-value*scale)
                else context.lineTo(i*.5,65-value*scale)
                gap = false
            }
        }
        context.stroke()
    }

    function displayMetrics() {
        const m = simulation.metrics()
        const format = (value: number | null) => value === null ? '—' : value.toFixed(1)
        rates.textContent = [
            'Физика ' + physicsHz + ' Гц · Опрос руля ' + pollingHz + ' Гц',
            'В память ' + m.sendHz + ' Гц · всего ' + m.sent,
            'Интервалы, мс · медиана ' + format(m.medianMs),
            'p95 ' + format(m.p95Ms) + ' · p99 ' + format(m.p99Ms) + ' · макс. ' + format(m.maxMs),
            'Возраст при отправке ' + format(m.ageMs) + ' мс',
            'Пропуски ' + m.skipped + ' · Ошибки ' + m.errors,
            'На ограничителе ' + (m.limitedPercent === null ? '—' : format(m.limitedPercent) + '%'),
        ].join('\n')
        status.textContent = [
            'FFB заблокирован · шкала и остановка не подтверждены. Измерений на валу нет.',
            'Имитация · ' + simulation.state,
            simulation.reason,
            'Только в памяти · ' + simulationLimits.maxNm + ' Н·м · ' + simulationLimits.slewNmPerSecond + ' Н·м/с',
        ].filter(Boolean).join('\n')
        action.textContent = simulation.state === 'Готово' ? 'Запустить имитацию'
            : simulation.state === 'Включено' ? 'Остановить'
            : simulation.state === 'Проверка' ? 'Отменить' : 'Проверить условия'
    }

    function frame(now: number, polled: boolean, visible: boolean) {
        if (polled) polls++
        if (!start) start = now
        if (now-start >= 1000) {
            const hz = 1000/(now-start)
            physicsHz = Math.round(steps*hz)
            pollingHz = Math.round(polls*hz)
            steps = polls = 0
            start = now
        }
        if (!visible || now-lastDraw < 100) return

        lastDraw = now
        displayMetrics()
        const last = raw[(cursor+raw.length-1)%raw.length]
        const command = simulation.command
        const sentNm = command ? (command.logical / simulationLimits.unitsPerNm).toFixed(2) : '—'
        calculated.textContent = 'Расчёт ' + last.toFixed(2)
        result.textContent = 'Предпросмотр ' + filtered.toFixed(2)
        limitedLabel.textContent = 'Ограничено ' + (simulation.limitedNm?.toFixed(2) ?? '—')
        commandLabel.textContent = 'В память ' + sentNm

        let peak = 10
        for (const value of raw) peak = Math.max(peak,Math.abs(value))
        context.clearRect(0,0,540,130)
        context.fillStyle = '#829ab4'
        context.fillRect(0,64,540,2)
        context.lineWidth = 3
        plot(raw,calculated.style.color,60/peak)
        plot(preview,result.style.color,60/peak)
        plot(limited,limitedLabel.style.color,60/peak)
        context.setLineDash([9,6])
        plot(sent,commandLabel.style.color,60/peak)
        context.setLineDash([])
    }

    return { panel, sample, frame, reset, stop }
}
