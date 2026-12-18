import { FfbSimulation, simulationLimits } from './ffbSimulation'
import { chartSeconds, TorqueAnalysis } from './torqueAnalysis'
import type { Dynamics } from './dynamics'
import type { WheelTorque } from './steeringTorque'

declare const __GAME_VERSION__: string

function contactSample(torque: WheelTorque, loadN: number) {
    return { ...torque, loadN, contactAfterStep: loadN > 0 }
}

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

function formatReport(source: string, summary: ReturnType<TorqueAnalysis['summary']>) {
    const { raw, preview, skippedSteps, clippedPercent, slewLimitedPercent, longestOppositeMs } = summary.comparison
    const spikes = summary.isolatedSpikes
    const seconds = (step: number | null) => step === null ? '—' : (step / summary.stepsPerSecond).toFixed(3)
    const nm = (value: number | null) => value?.toFixed(3) ?? '—'
    const row = (title: string, a: string | number, b: string | number) =>
        title.padEnd(10) + String(a).padStart(9) + String(b).padStart(10)
    const lines = [source + ' · ' + summary.steps + ' шагов']
    if (summary.invalidSteps) lines.push('Пропуски · ' + summary.invalidSteps)
    lines.push(
        'Выбросы в 1 шаг · |М| > ' + spikes.thresholdNm + ' Н·м · ' + spikes.count,
        'На первом шаге кадра · ' + spikes.firstInBatch,
        'При изменении оси · ' + spikes.axisChanges,
        'Смен знака выбросов · ' + spikes.signChanges,
    )
    if (skippedSteps) {
        lines.push('Пик за заезд ' + nm(summary.raw.peakNm) + ' Н·м',
            'на ' + seconds(summary.raw.peakStep) + ' с',
            'Пересчёт с нуля после ' + seconds(skippedSteps) + ' с')
    }

    lines.push(
        row('Н·м','Расчёт','Просмотр'),
        row('Пик',nm(raw.peakNm),nm(preview.peakNm)),
        row('Время, с',seconds(raw.peakStep),seconds(preview.peakStep)),
        row('Макс. |Δ|',nm(raw.maxJumpNm),nm(preview.maxJumpNm)),
        row('Время, с',seconds(raw.jumpStep),seconds(preview.jumpStep)),
        row('Смен знака',raw.signChanges,preview.signChanges),
        'Порог знака ±' + summary.signThresholdNm + ' Н·м',
    )
    if (clippedPercent !== null && slewLimitedPercent !== null) {
        lines.push(
            'Разный знак подряд до ' + longestOppositeMs.toFixed(1) + ' мс',
            'Ограничение предпросмотра',
            'по модулю ' + clippedPercent.toFixed(1) + '% шагов',
            'по скорости ' + slewLimitedPercent.toFixed(1) + '% шагов',
        )
    }
    lines.push('Без измерений на валу.')
    return lines.join('\n')
}

export function createTorqueMonitor(restriction: () => string | undefined) {
    let simulation = new FfbSimulation(restriction)
    const analysis = new TorqueAnalysis()
    let source = 'Свободный заезд'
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
    label.append('Руль · ' + chartSeconds + ' с · Н·м\n',calculated,' · ',result,'\n',limitedLabel,' · ',commandLabel)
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
        else if (simulation.state === 'Готово') {
            if (simulation.tryStart()) {
                limited.fill(NaN)
                sent.fill(NaN)
            }
        } else void simulation.prepare()
    }
    controls.append(action,download)
    const status = document.createElement('div')
    status.style.marginBlock = '8px'
    const details = document.createElement('details')
    const heading = document.createElement('summary')
    heading.style.cssText = 'cursor:pointer;color:#65f1fa;padding:6px 0'
    const report = document.createElement('div')
    report.style.cssText = 'margin-bottom:10px;white-space:pre-wrap'
    details.append(heading,report)
    panel.append(label,chart,smoothing.row,peakLimit.row,details,rates,status,controls)

    const { raw, preview } = analysis
    const limited = new Float64Array(raw.length).fill(NaN)
    const sent = new Float64Array(raw.length).fill(NaN)
    let limit = Infinity
    let start = 0
    let steps = 0
    let polls = 0
    let physicsHz = 0
    let pollingHz = 0
    let lastDraw = -Infinity

    function configure() {
        const amount = smoothing.input.valueAsNumber
        const rate = amount ? 30 * (110-amount) / (1.2*amount) : Infinity
        limit = peakLimit.input.valueAsNumber || Infinity
        smoothing.caption.textContent = 'Предпросмотр · сглаживание ' + amount + '%' +
            (amount ? ' · ' + rate.toFixed(1) + ' Н·м/с' : ' · выкл.')
        peakLimit.caption.textContent = 'Предел предпросмотра · ' + (limit === Infinity ? 'выкл.' : limit + ' Н·м')
        analysis.configure(limit,rate)
        lastDraw = -Infinity
    }
    smoothing.input.oninput = peakLimit.input.oninput = configure
    configure()

    function stop(reason: string) {
        simulation.stop(reason)
        lastDraw = -Infinity
    }

    function reset(name = 'Свободный заезд') {
        stop('Сброс')
        simulation = new FfbSimulation(restriction)
        source = name
        analysis.reset()
        limited.fill(NaN)
        sent.fill(NaN)
        start = steps = polls = physicsHz = pollingHz = 0
    }

    function sample(car: Dynamics, steering: number, rawAxis: number | null, firstInBatch: boolean) {
        const { left, right, totalNm } = car.steeringTorque
        const now = performance.now()
        const { cursor } = analysis
        const step = analysis.sample({
            atMs: now, rawNm: totalNm, rawAxis, steering, firstInBatch,
            left: contactSample(left, car.wheels[0].load),
            right: contactSample(right, car.wheels[1].load),
        })
        simulation.sample(totalNm, now, step)
        const command = simulation.command
        limited[cursor] = simulation.limitedNm ?? NaN
        sent[cursor] = command ? command.logical / simulationLimits.unitsPerNm : NaN
        steps++
    }

    function downloadLog() {
        const { cursor, count } = analysis
        const summary = analysis.summary()
        const samples = Array.from({ length: count }, (_, i) => {
            const index = (cursor+raw.length-count+i) % raw.length
            const { step, atMs, rawAxis, steering, firstInBatch } = analysis.recent[index]
            return {
                step, atMs, rawAxis, steering, firstInBatch,
                rawNm: raw[index], previewNm: preview[index],
                limitedNm: limited[index], sentNm: sent[index],
            }
        })
        const log = {
            gameVersion: typeof __GAME_VERSION__ === 'string' ? __GAME_VERSION__ : 'неизвестна',
            physicsHz, pollingHz, smoothingPercent: smoothing.input.valueAsNumber,
            previewLimitNm: Number.isFinite(limit) ? limit : null,
            source, summary, samples, extremumWindows: analysis.extremumWindows(), simulation: simulation.snapshot(),
        }
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(log)], { type: 'application/json' }))
        link.download = 'ffb-memory.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href),1000)
    }

    function plot(data: Float64Array, color: string, scale: number) {
        const spacing = (chart.width - 1) / (data.length - 1)
        context.beginPath()
        context.strokeStyle = color
        let gap = true
        for (let i = 0; i < data.length; i++) {
            const value = data[(i+analysis.cursor)%data.length]
            if (!Number.isFinite(value)) {
                gap = true
                continue
            }

            const x = .5 + i * spacing
            const y = chart.height / 2 - value * scale
            if (gap) context.moveTo(x,y)
            context.lineTo(x,y)
            gap = false
        }
        context.stroke()
    }

    function displayMetrics() {
        const m = simulation.metrics()
        const format = (value: number | null) => value === null ? '—' : value.toFixed(1)
        rates.textContent = [
            'Физика ' + physicsHz + ' Гц · Опрос руля ' + pollingHz + ' Гц',
            'Имитация · цель ' + simulationLimits.forceHz + ' Гц · последний сеанс',
            'В память ' + m.sendHz + ' Гц · всего ' + m.sent,
            'Пусков ' + m.starts + ' · истечений ' + m.expirations,
            'Разрывов ' + m.gaps + ' · всего ' + format(m.gapMs) + ' мс · макс. ' + format(m.maxGapMs) + ' мс',
            'Модель базы ' + (m.outputNm === null ? '—' : m.outputNm.toFixed(3) + ' Н·м'),
            'Интервалы, мс · медиана ' + format(m.medianMs),
            'p95 ' + format(m.p95Ms) + ' · p99 ' + format(m.p99Ms) + ' · макс. ' + format(m.maxMs),
            'Возраст при отправке ' + format(m.ageMs) + ' мс',
            'Сред. ' + format(m.meanAgeMs) + ' · макс. ' + format(m.maxAgeMs) + ' мс',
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
        const summary = analysis.summary()
        heading.textContent = 'Сводка заезда · ' + summary.seconds.toFixed(2) + ' с'
        if (details.open) report.textContent = formatReport(source,summary)
        const command = simulation.command
        const sentNm = command ? (command.logical / simulationLimits.unitsPerNm).toFixed(2) : '—'
        calculated.textContent = 'Расчёт ' + (summary.raw.lastNm?.toFixed(2) ?? '—')
        result.textContent = 'Предпросмотр ' + (summary.comparison.preview.lastNm?.toFixed(2) ?? '—')
        limitedLabel.textContent = 'Ограничено ' + (simulation.limitedNm?.toFixed(2) ?? '—')
        commandLabel.textContent = 'В память ' + sentNm

        let peak = 10
        for (const data of [raw,preview]) {
            for (const value of data) if (Number.isFinite(value)) peak = Math.max(peak,Math.abs(value))
        }
        context.clearRect(0,0,chart.width,chart.height)
        context.fillStyle = '#829ab4'
        context.fillRect(0,chart.height / 2 - 1,chart.width,2)
        context.lineWidth = 3
        context.lineCap = 'round'
        context.lineJoin = 'round'
        plot(raw,calculated.style.color,60/peak)
        plot(preview,result.style.color,60/peak)
        plot(limited,limitedLabel.style.color,60/peak)
        context.setLineDash([9,6])
        plot(sent,commandLabel.style.color,60/peak)
        context.setLineDash([])
    }

    return { panel, sample, frame, reset, stop }
}
