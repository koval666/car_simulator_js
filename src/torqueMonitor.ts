import { createKeyboardDemo } from './keyboardDemo'
import { simulationLimits } from './ffbSimulation'
import { chartSeconds, type TorqueAnalysis } from './torqueAnalysis'
import {
    defaultPreviewSettings, defaultSimulationSettings, responseMs, type SimulationSettings, type TorqueSettings
} from './torqueSignal'
import type { TorqueRequest, TorqueResponse } from './torqueWorker'

type TorqueFrame = Extract<TorqueResponse, { type: 'frame' }>['data']

function slider(name: string, max: number, initial: number, min = 0) {
    const row = document.createElement('label')
    const caption = document.createElement('span')
    const input = document.createElement('input')
    input.type = 'range'
    input.min = String(min)
    input.max = String(max)
    input.valueAsNumber = initial
    input.name = name
    row.append(caption,input)
    return { row, caption, input }
}

function smoothingLabel(amount: number) {
    return amount ? amount + '% · τ ' + responseMs(amount).toFixed(1) + ' мс' : 'выкл.'
}

function signalControls(target: 'preview' | 'simulation', defaults: TorqueSettings) {
    const preview = target === 'preview'
    const group = document.createElement('fieldset')
    group.className = target
    const legend = document.createElement('legend')
    legend.textContent = preview ? 'Предпросмотр' : 'Имитация в памяти'
    const hint = document.createElement('div')
    const description = preview ? 'Только график. 100% сохраняет масштаб расчёта.'
        : 'Настройки фиксируются при запуске. Пределы базы действуют всегда.'
    hint.textContent = description
    const gain = slider(preview ? 'gain' : 'simulationGain',100,defaults.gainPercent,1)
    const smoothing = slider(preview ? 'smoothing' : 'simulationSmoothing',100,defaults.smoothingPercent)
    group.append(legend,hint,gain.row,smoothing.row)

    function settings() {
        return { gainPercent: gain.input.valueAsNumber, smoothingPercent: smoothing.input.valueAsNumber }
    }

    function labelSettings() {
        const { gainPercent, smoothingPercent } = settings()
        gain.caption.textContent = 'Масштаб · ' + gainPercent + '%'
        smoothing.caption.textContent = 'Сглаживание · ' + smoothingLabel(smoothingPercent)
    }

    function lock(active: boolean) {
        group.disabled = active
        if (preview) hint.textContent = active ? 'Остановите имитацию для пересчёта графика.' : description
    }

    function restore(settings: TorqueSettings) {
        gain.input.valueAsNumber = settings.gainPercent
        smoothing.input.valueAsNumber = settings.smoothingPercent
        labelSettings()
    }

    gain.input.oninput = smoothing.input.oninput = labelSettings
    labelSettings()
    return { group, settings, lock, restore }
}

function fullForceLabel(fullForceKmh: number) {
    return fullForceKmh ? 'Полное усилие от ' + fullForceKmh + ' км/ч' : 'Полное усилие от 0 км/ч · ослабление выкл.'
}

function createSimulationControls() {
    const signal = signalControls('simulation',defaultSimulationSettings)
    const parked = slider('parkedPercent',100,defaultSimulationSettings.parkedPercent)
    const fullForce = slider('fullForceKmh',20,defaultSimulationSettings.fullForceKmh)
    const hint = document.createElement('div')
    hint.textContent = 'Усилие растёт линейно до заданной скорости. Чтобы отключить ослабление, задайте порог 0 км/ч.'
    signal.group.append(parked.row,fullForce.row,hint)

    function settings(): SimulationSettings {
        return {
            ...signal.settings(),
            parkedPercent: parked.input.valueAsNumber,
            fullForceKmh: fullForce.input.valueAsNumber,
        }
    }

    function labelSettings() {
        parked.caption.textContent = 'Усилие на месте · ' + parked.input.valueAsNumber + '% от обычного'
        fullForce.caption.textContent = fullForceLabel(fullForce.input.valueAsNumber)
    }

    function restore(settings: SimulationSettings) {
        signal.restore(settings)
        parked.input.valueAsNumber = settings.parkedPercent
        fullForce.input.valueAsNumber = settings.fullForceKmh
        labelSettings()
    }

    parked.input.oninput = fullForce.input.oninput = labelSettings
    labelSettings()
    return { group: signal.group, lock: signal.lock, settings, restore }
}

function formatReport(source: string, summary: ReturnType<TorqueAnalysis['summary']>) {
    const { raw, preview, skippedSteps, clippedPercent, longestOpposite, longestOppositeMs } = summary.comparison
    const spikes = summary.isolatedSpikes
    const seconds = (step: number | null) => step === null ? '—' : (step / summary.stepsPerSecond).toFixed(3)
    const nm = (value: number | null) => value?.toFixed(3) ?? '—'
    const row = (title: string, a: string | number, b: string | number) =>
        title.padEnd(10) + String(a).padStart(9) + String(b).padStart(10)
    const lines = [source + ' · ' + summary.steps + ' шагов']
    if (summary.invalidSteps) lines.push('Пропуски · ' + summary.invalidSteps)
    lines.push(
        'Выбросы в 1 шаг · |М| > ' + spikes.thresholdNm + ' Н·м · ' + spikes.count,
        'На первом шаге цикла · ' + spikes.firstInBatch,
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
        'Макс. |Δ| за ' + summary.change.intervalMs + ' мс · ' + nm(summary.change.maxNm) + ' Н·м',
        'Порог знака ±' + summary.signThresholdNm + ' Н·м',
    )
    if (clippedPercent !== null) {
        lines.push('Разный знак подряд до ' + longestOppositeMs.toFixed(1) + ' мс')
        if (longestOpposite) lines.push('Шаги ' + longestOpposite.startStep + '–' + longestOpposite.endStep)
        lines.push('Обрезано по модулю · ' + clippedPercent.toFixed(1) + '% шагов')
    }
    lines.push('Без измерений на валу.')
    return lines.join('\n')
}

export function createTorqueMonitor(restriction: () => string | undefined,
    send: (request: TorqueRequest) => void) {

    let latest: TorqueFrame | undefined
    let lastRequest = -Infinity
    const panel = document.createElement('div')
    const label = document.createElement('div')
    const scaleLabel = document.createElement('span')
    const calculated = document.createElement('span')
    calculated.style.color = '#65f1fa'
    const result = document.createElement('span')
    result.style.color = '#ffb157'
    const limitedLabel = document.createElement('span')
    limitedLabel.style.color = '#87ee99'
    const commandLabel = document.createElement('span')
    commandLabel.style.color = '#ca9fff'
    const outputLabel = document.createElement('span')
    outputLabel.style.color = '#ff85a8'
    label.append('Руль · ' + chartSeconds + ' с · ',scaleLabel,'\n',calculated,' · ',result,'\n',limitedLabel,' · ',commandLabel,'\n',outputLabel)
    const chart = document.createElement('canvas')
    chart.width = 540
    chart.height = 130
    const context = chart.getContext('2d')!
    const rates = document.createElement('div')
    panel.className = 'torque-monitor'
    const keyboardDemo = createKeyboardDemo(stop)
    const previewControls = signalControls('preview',defaultPreviewSettings)
    const simulationControls = createSimulationControls()
    const peakLimit = slider('peakLimit',25,0)
    previewControls.group.append(peakLimit.row)
    const controls = document.createElement('div')
    controls.className = 'actions'
    const action = document.createElement('button')
    const download = document.createElement('button')
    download.textContent = 'Журнал JSON'
    download.onclick = () => send({ type: 'log' })
    action.textContent = 'Проверить условия'
    action.onclick = () => {
        if (latest?.state === 'Включено' || latest?.state === 'Проверка') stop('Остановлено вручную')
        else if (latest?.state === 'Готово') {
            lockSettings(true)
            send({
                type: 'start', sessionId: latest.sessionId, settings: simulationControls.settings(),
                restriction: restriction(), keyboardDemo: keyboardDemo.selected,
            })
        } else send({ type: 'prepare', restriction: restriction() })
    }
    controls.append(action,download)
    const status = document.createElement('div')
    const details = document.createElement('details')
    const heading = document.createElement('summary')
    const report = document.createElement('div')
    report.style.whiteSpace = 'pre-wrap'
    details.append(heading,report)
    const statistics = document.createElement('details')
    const statisticsHeading = document.createElement('summary')
    statisticsHeading.textContent = 'Частоты и задержки'
    statistics.append(statisticsHeading,rates)
    panel.append(label,chart,previewControls.group,details,simulationControls.group,keyboardDemo.panel,status,controls,statistics)

    function labelLimit() {
        const limit = peakLimit.input.valueAsNumber
        peakLimit.caption.textContent = 'Предел предпросмотра · ' + (limit ? limit + ' Н·м' : 'выкл.')
    }

    function lockSettings(active: boolean) {
        previewControls.lock(active)
        simulationControls.lock(active)
    }

    function updatePreview() {
        if (previewControls.group.disabled) return
        send({ type: 'preview', settings: previewControls.settings(), limitNm: peakLimit.input.valueAsNumber || null })
        lastRequest = -Infinity
    }

    peakLimit.input.oninput = labelLimit
    previewControls.group.onchange = updatePreview
    labelLimit()

    function stop(reason: string) {
        keyboardDemo.clearPermission()
        send({ type: 'stop', reason })
        lastRequest = -Infinity
    }

    function reset() {
        latest = undefined
        lockSettings(false)
        context.clearRect(0,0,chart.width,chart.height)
        for (const item of [scaleLabel,calculated,result,limitedLabel,commandLabel,outputLabel,status,rates,heading,report]) {
            item.textContent = ''
        }
        action.textContent = 'Проверить условия'
        updatePreview()
    }

    function receive(reply: TorqueResponse) {
        if (reply.type === 'frame') {
            const active = reply.data.state === 'Включено'
            if (active !== previewControls.group.disabled) lockSettings(active)
            if (active && latest?.state !== 'Включено') {
                const { previewSettings, metrics } = reply.data
                previewControls.restore(previewSettings)
                peakLimit.input.valueAsNumber = previewSettings.limitNm ?? 0
                labelLimit()
                if (metrics.settings) simulationControls.restore(metrics.settings)
            }
            if (reply.data.state === 'Заблокировано' || reply.data.state === 'Выключено') {
                if (latest?.sessionId !== reply.data.sessionId || latest.state !== reply.data.state) {
                    keyboardDemo.clearPermission()
                }
            }
            latest = reply.data
            display(latest)
            return
        }

        const log = reply.data
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(log)], { type: 'application/json' }))
        link.download = 'ffb-memory.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href),1000)
    }

    function plot(data: Float64Array, cursor: number, color: string, scale: number) {
        const spacing = (chart.width - 1) / (data.length - 1)
        context.beginPath()
        context.strokeStyle = color
        let gap = true
        for (let i = 0; i < data.length; i++) {
            const value = data[(i+cursor)%data.length]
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

    function displayMetrics(simulation: TorqueFrame) {
        const { metrics: m, physicsHz, pollingHz, frameHz } = simulation
        const session = m.sessionRates?.actual
        const limits = m.limits
        const opposite = m.outputOpposite
        const format = (value: number | null) => value === null ? '—' : value.toFixed(1)
        const formatLimits = (group: NonNullable<typeof limits>['bySpeed']['moving']) => [
            'Модуль · ' + format(group.magnitude.commandPercent) + ' / ' + format(group.magnitude.timePercent),
            'Скорость · ' + format(group.slew.commandPercent) + ' / ' + format(group.slew.timePercent),
        ]
        rates.textContent = [
            'Физика ' + physicsHz + ' Гц · Опрос руля ' + pollingHz + ' Гц',
            'Кадры ' + frameHz + ' Гц',
            'Имитация · цель ' + simulationLimits.forceHz + ' Гц · последний сеанс',
            ...(session ? [
                'За сеанс · команды ' + format(session.commandHz) + ' Гц · пуски ' + format(session.startHz) + ' Гц',
                'Физика ' + format(session.physicsHz) + ' Гц · опрос ' + format(session.pollingHz) + ' Гц',
                'Кадры ' + format(session.frameHz) + ' Гц',
            ] : []),
            'За последнюю секунду сеанса ' + m.sendHz + ' · всего ' + m.sent,
            'Пусков ' + m.starts + ' · истечений ' + m.expirations,
            'Разрывов ' + m.gaps + ' · всего ' + format(m.gapMs) + ' мс · макс. ' + format(m.maxGapMs) + ' мс',
            'Модель базы ' + (m.outputNm === null ? '—' : m.outputNm.toFixed(3) + ' Н·м'),
            'Интервалы, мс · медиана ' + format(m.medianMs),
            'p95 ' + format(m.p95Ms) + ' · p99 ' + format(m.p99Ms) + ' · макс. ' + format(m.maxMs),
            'Возраст при отправке ' + format(m.ageMs) + ' мс',
            'Сред. ' + format(m.meanAgeMs) + ' · макс. ' + format(m.maxAgeMs) + ' мс',
            'Пропуски ' + m.skipped + ' · Ошибки ' + m.errors,
            m.settings && 'Настройки сеанса · ' + m.settings.gainPercent + '% · сглаживание ' +
                smoothingLabel(m.settings.smoothingPercent),
            m.settings && 'На месте · ' + m.settings.parkedPercent + '% от обычного',
            m.settings && fullForceLabel(m.settings.fullForceKmh),
            ...(limits ? [
                'Ограничения · % команд / % времени',
                ...formatLimits(limits),
                'Оба · ' + format(limits.both.commandPercent) + ' / ' + format(limits.both.timePercent),
                'Хотя бы одно · ' + format(limits.either.commandPercent) + ' / ' + format(limits.either.timePercent),
                'Стоянка < ' + limits.bySpeed.thresholdMps + ' м/с · команд ' + limits.bySpeed.stationary.freshCommands,
                ...formatLimits(limits.bySpeed.stationary),
                'Движение · команд ' + limits.bySpeed.moving.freshCommands,
                ...formatLimits(limits.bySpeed.moving),
                'Начальный ноль · ' + format(limits.bySpeed.initial.elapsedMs) + ' мс',
            ] : []),
            ...(opposite ? [
                'Разный знак · расчёт и выход модели',
                'Всего / подряд, мс',
                'От ' + opposite.signThresholdNm + ' Н·м · ' + opposite.totalMs + ' / ' + opposite.longestMs,
                'Без порога · ' + opposite.strict.totalMs + ' / ' + opposite.strict.longestMs,
                opposite.longest && 'С порогом · шаги ' + opposite.longest.startStep + '–' + opposite.longest.endStep,
            ] : []),
        ].filter(Boolean).join('\n')
        status.textContent = [
            'FFB заблокирован · шкала и остановка не подтверждены. Измерений на валу нет.',
            'Имитация · ' + simulation.state,
            simulation.reason,
            'Пределы · ±' + simulationLimits.maxNm + ' Н·м · ' + simulationLimits.slewNmPerSecond + ' Н·м/с',
        ].filter(Boolean).join('\n')
        action.textContent = simulation.state === 'Готово' ? 'Запустить имитацию'
            : simulation.state === 'Включено' ? 'Остановить'
            : simulation.state === 'Проверка' ? 'Отменить' : 'Проверить условия'
    }

    function frame(now: number, visible: boolean) {
        if ((!visible && !keyboardDemo.selected) || now - lastRequest < 100) return
        lastRequest = now
        send({ type: 'frame' })
    }

    function display(simulation: TorqueFrame) {
        displayMetrics(simulation)
        const { source, summary, cursor, raw, preview, limited, sent, output } = simulation
        heading.textContent = 'Сводка заезда · ' + summary.seconds.toFixed(2) + ' с'
        if (details.open) report.textContent = formatReport(source,summary)
        outputLabel.textContent = 'Выход модели ' + (simulation.metrics.outputNm?.toFixed(2) ?? '—')
        calculated.textContent = 'Расчёт ' + (summary.raw.lastNm?.toFixed(2) ?? '—')
        result.textContent = 'Предпросмотр ' + (summary.comparison.preview.lastNm?.toFixed(2) ?? '—')
        limitedLabel.textContent = 'Ограничено ' + (simulation.limitedNm?.toFixed(2) ?? '—')
        commandLabel.textContent = 'В память ' + (simulation.sentNm?.toFixed(2) ?? '—')

        let peak = 10
        for (const data of [raw,preview]) {
            for (const value of data) if (Number.isFinite(value)) peak = Math.max(peak,Math.abs(value))
        }
        context.clearRect(0,0,chart.width,chart.height)
        peak = Math.ceil(peak)
        const scale = (chart.height / 2 - 2) / peak
        scaleLabel.textContent = '±' + peak + ' Н·м'
        context.fillStyle = '#829ab4'
        context.fillRect(0,chart.height / 2 - 1,chart.width,2)
        context.lineWidth = 3
        context.lineCap = 'round'
        context.lineJoin = 'round'
        plot(raw,cursor,calculated.style.color,scale)
        plot(preview,cursor,result.style.color,scale)
        plot(limited,cursor,limitedLabel.style.color,scale)
        context.setLineDash([9,6])
        plot(sent,cursor,commandLabel.style.color,scale)
        context.setLineDash([3,7])
        plot(output,cursor,outputLabel.style.color,scale)
        context.setLineDash([])
    }

    return { panel, keyboardDemo, frame, reset, stop, receive, readSignal: () => latest }
}
