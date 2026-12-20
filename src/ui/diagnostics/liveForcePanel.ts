import { requestHidReport, type HidDevice, type HidNavigator } from '../../ffb/hid/hidReport'
import { isPulse, LiveFrames, runLiveForce, type ForceMode } from '../../ffb/liveForce'
import type { Display } from '../../simulation/simulationProtocol'
import { setupLiveForceChart } from './liveForceChart'
import { LiveForceMetrics } from '../../ffb/liveForceMetrics'
import { nowMs } from '../../simulation/clock'

declare const __GAME_VERSION__: string

export function setupLiveForcePanel(restriction: (mode: ForceMode) => string | undefined) {
    let activeFrames: LiveFrames | undefined

    const panel = document.querySelector<HTMLDetailsElement>('#live-force')!
    const select = panel.querySelector<HTMLButtonElement>('#force-select')!
    const controls = panel.querySelector('fieldset')!
    const ready = panel.querySelector<HTMLInputElement>('#force-ready')!
    const sign = panel.querySelector('select')!
    const positive = panel.querySelector<HTMLButtonElement>('#force-plus')!
    const negative = panel.querySelector<HTMLButtonElement>('#force-minus')!
    const strength = panel.querySelector<HTMLInputElement>('#force-strength')!
    const level = panel.querySelector('#force-level')!
    const smoothing = panel.querySelector<HTMLInputElement>('#force-smoothing')!
    const response = panel.querySelector('#force-response')!
    const rise = panel.querySelector<HTMLInputElement>('#force-rise')!
    const riseValue = panel.querySelector('#force-rise-value')!
    const summary = panel.querySelector<HTMLElement>('#force-metrics')!
    const limit = panel.querySelector<HTMLInputElement>('#force-limit')!
    const driver = panel.querySelector<HTMLInputElement>('#force-driver')!
    const chart = setupLiveForceChart(panel)
    const warning = panel.querySelector<HTMLElement>('#force-warning')!
    const drive = panel.querySelector<HTMLButtonElement>('#force-drive')!
    const stopButton = document.querySelector<HTMLButtonElement>('#force-stop')!
    const status = panel.querySelector('#force-status')!
    const download = panel.querySelector<HTMLButtonElement>('#force-log')!
    const hid = (navigator as HidNavigator).hid
    let device: HidDevice | undefined
    let session: AbortController | undefined
    const pulses = new Set<ForceMode>()

    function show(message: string) {
        status.textContent = message
    }

    function update() {
        select.disabled = !hid || !navigator.locks || !!session
        controls.disabled = !device || !!session
        sign.disabled = pulses.size !== 2
        const percent = strength.valueAsNumber
        driver.disabled = !!session
        limit.disabled = !!session
        const muted = limit.valueAsNumber === 0
        positive.disabled = negative.disabled = muted
        level.textContent = percent + '% · ×' + (percent / 100).toFixed(2)
        response.textContent = smoothing.valueAsNumber ? smoothing.value + ' мс' : 'выкл.'
        riseValue.textContent = rise.valueAsNumber ? rise.value + '% HID/с' : 'выкл.'
        warning.hidden = false
        warning.textContent = muted ? 'Предел пика 0% · все команды усилия выключены.'
            : percent === 0 ? 'Выход в заезде выключен. Доступны только импульсы.'
            : 'Множитель не ограничивает пик. Возможен резкий поворот.'
        drive.disabled = muted || sign.disabled || !sign.value || percent === 0
        stopButton.hidden = !session
    }

    function clear() {
        ready.checked = false
        pulses.clear()
        strength.value = strength.defaultValue
        smoothing.value = smoothing.defaultValue
        rise.value = rise.defaultValue
        sign.value = ''
        update()
    }

    function stop(reason: string) {
        if (!session || session.signal.aborted) return
        session.abort(new Error(reason))
        show(reason + ' · ожидаем остановку. Если усилие осталось, нажмите Torque Off.')
    }

    select.onclick = async () => {
        if (!hid || session) return
        device = undefined
        clear()
        select.disabled = true
        try {
            const result = await requestHidReport(hid)
            device = result?.matchedDevice
            show(device ? 'Simucube 2 Pro · поставьте игру на паузу для импульсов.' : result?.summary ?? 'Выбор отменён')
        } catch (error) {
            show(String(error))
        } finally {
            update()
        }
    }

    function driverMaximum() {
        return driver.validity.valid && driver.value !== '' ? driver.valueAsNumber : undefined
    }

    async function start(event: Event, mode: ForceMode) {
        if (!event.isTrusted || session || !device || !panel.open) return
        if (!ready.checked) return show('Подтвердите готовность базы.')
        if (!isPulse(mode) && drive.disabled) return
        const reason = restriction(mode)
        if (reason) return show(reason)
        if (!driver.reportValidity()) return
        const driverMaxNm = driverMaximum()
        const peakPercent = limit.valueAsNumber
        chart.reset()
        session = new AbortController()
        update()
        show('Подключение к базе…')
        download.hidden = true
        summary.hidden = true
        const timeout = window.setTimeout(() => stop('WebHID не отвечает'), 3500)
        let watchdog: number | undefined
        const settings = {
            mode, invert: sign.value === 'right', gainPercent: strength.valueAsNumber, peakPercent,
            smoothingMs: smoothing.valueAsNumber, risePercentPerSecond: rise.valueAsNumber,
        }
        const metrics = new LiveForceMetrics()
        const frames = new LiveFrames(metrics)
        if (!isPulse(mode)) activeFrames = frames
        const log = await runLiveForce(device, settings, session.signal,
            () => panel.open ? restriction(mode) : 'Панель закрыта', frames, message => {
                window.clearTimeout(timeout)
                window.clearTimeout(watchdog)
                watchdog = window.setTimeout(() => {
                    stop('Задержка WebHID')
                    show('WebHID не отвечает. Нажмите Torque Off.')
                }, 500)
                show(message)
            }, (at, levels) => {
                const before = nowMs()
                const visible = !panel.closest('main.clean')
                chart.record(at, levels, visible)
                metrics.recordChart(at, visible, nowMs() - before)
            })
        activeFrames = undefined
        chart.draw()
        window.clearTimeout(timeout)
        window.clearTimeout(watchdog)
        session = undefined
        if (!isPulse(mode)) {
            const { physicsHz, polls, output, inputAge, clipped, missedPeriods, late } = log.metrics
            const number = (value: number | null) => value === null ? '—' : value.toFixed(1)
            const times = (d: typeof inputAge) => [d.p50Ms, d.p95Ms, d.p99Ms, d.maxMs].map(number).join(' / ')
            summary.textContent = [
                `Физика ${number(physicsHz)} · опрос ${number(polls.hz)} · Start ${number(output.hz)} Гц`,
                'Медиана / p95 / p99 / макс. в мс',
                'Интервал Start · ' + times(output.intervals),
                'Данные открыты · ' + times(log.metrics.visibleIntervals),
                'Данные скрыты · ' + times(log.metrics.hiddenIntervals),
                'Возраст расчёта · ' + times(log.metrics.stepAge),
                'Возраст ввода · ' + times(inputAge),
                'Запись величины · ' + times(log.metrics.magnitudeTime),
                'Запуск эффекта · ' + times(log.metrics.startTime),
                'Получено снимков · ' + number(log.metrics.snapshots.hz) + ' Гц · заменено до выдачи ' + log.metrics.superseded,
                `Команд ${output.count} · отсечка пика ${clipped} · ограничение роста ${log.metrics.riseLimited}`,
                `Пропущено периодов ${missedPeriods} · поздних ответов Start ${late}`,
            ].join('\n')
            summary.hidden = false
        }
        download.hidden = false
        download.onclick = () => {
            const link = document.createElement('a')
            const json = JSON.stringify({ gameVersion: __GAME_VERSION__, driverMaxNm: driverMaxNm ?? null, ...log }, null, 2)
            link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
            link.download = 'ffb-live.json'
            link.click()
            window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
        }
        if (log.success && isPulse(mode)) {
            pulses.add(mode)
            sign.value = ''
        } else if (isPulse(mode) || log.cleanupFailed || log.cleanup.length !== 3) {
            clear()
        } else {
            ready.checked = false
        }
        update()
    }

    function updateScale() {
        chart.setScale(limit.valueAsNumber, driverMaximum())
        update()
    }

    positive.onclick = event => start(event, 'positive')
    negative.onclick = event => start(event, 'negative')
    drive.onclick = event => start(event, 'drive')
    strength.oninput = smoothing.oninput = rise.oninput = update
    driver.oninput = limit.oninput = updateScale
    sign.onchange = update
    stopButton.onclick = () => stop('Ручная остановка')
    panel.ontoggle = () => { if (!panel.open) stop('Панель закрыта') }
    window.addEventListener('keydown', event => { if (event.code === 'Escape') stop('Esc') })
    window.addEventListener('pagehide', () => stop('Страница закрыта'))
    hid?.addEventListener('disconnect', event => {
        if ((event as Event & { device: HidDevice }).device !== device) return
        stop('База отключена')
        device = undefined
        clear()
        show('База отключена. Проверьте Torque Off.')
    })
    clear()
    chart.setScale(limit.valueAsNumber, driverMaximum())
    if (select.disabled) show('Нужны WebHID и Web Locks · Chrome на HTTPS или localhost')
    return {
        stop, redraw: chart.draw,
        get driving() { return !!activeFrames },
        accept(frame: Display, publishedMs: number, receivedMs: number) {
            activeFrames?.accept(frame, publishedMs, receivedMs)
        },
        poll() { activeFrames?.metrics.polls.record(nowMs()) },
    }
}
