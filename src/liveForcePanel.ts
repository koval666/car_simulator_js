import { requestHidReport, type HidDevice, type HidNavigator } from './hidReport'
import { isPulse, runLiveForce, type ForceMode, type WheelPosition } from './liveForce'
import { steeringLock } from './coupe'
import type { Display } from './simulationProtocol'
import { setupLiveForceChart } from './liveForceChart'

declare const __GAME_VERSION__: string

export function setupLiveForcePanel(restriction: (mode: ForceMode) => string | undefined,
    keyboardSelected: () => boolean,
    readFrame: () => Display | undefined,
    readPosition: () => WheelPosition | undefined) {

    const panel = document.querySelector<HTMLDetailsElement>('#live-force')!
    const select = panel.querySelector<HTMLButtonElement>('#force-select')!
    const controls = panel.querySelector('fieldset')!
    const ready = panel.querySelector<HTMLInputElement>('#force-ready')!
    const sign = panel.querySelector('select')!
    const positive = panel.querySelector<HTMLButtonElement>('#force-plus')!
    const negative = panel.querySelector<HTMLButtonElement>('#force-minus')!
    const strength = panel.querySelector<HTMLInputElement>('#force-strength')!
    const gain = panel.querySelector<HTMLElement>('#force-gain')!
    const position = panel.querySelector<HTMLElement>('#follow-position')!
    const angles = panel.querySelector<HTMLElement>('#follow-angles')!
    const confirmation = panel.querySelector<HTMLElement>('#follow-confirm')!
    const followReady = panel.querySelector<HTMLInputElement>('#follow-ready')!
    const level = panel.querySelector('#force-level')!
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
    let angleTimer: number | undefined

    function showAngles() {
        const frame = readFrame()
        const wheel = readPosition()
        const target = frame ? (frame.current.pose.steering * steeringLock).toFixed(1) + '°' : '—'
        const actual = wheel ? wheel.actualDeg.toFixed(1) + '°' : 'нет A0'
        angles.textContent = 'В игре ' + target + ' · На базе ' + actual
    }

    function updateAngles() {
        window.clearInterval(angleTimer)
        if (!panel.open || !keyboardSelected()) return
        showAngles()
        angleTimer = window.setInterval(showAngles, 100)
    }

    function show(message: string) {
        status.textContent = message
    }

    function update() {
        select.disabled = !hid || !navigator.locks || !!session
        controls.disabled = !device || !!session
        sign.disabled = pulses.size !== 2
        const percent = strength.valueAsNumber
        const follow = keyboardSelected()
        gain.hidden = follow
        position.hidden = confirmation.hidden = !follow
        if (!follow) followReady.checked = false
        updateAngles()
        driver.disabled = !!session
        limit.disabled = !!session
        const muted = limit.valueAsNumber === 0
        positive.disabled = negative.disabled = muted
        level.textContent = percent + '% · ×' + (percent / 100).toFixed(2)
        warning.textContent = muted ? 'Предел пика 0% · все команды усилия выключены.'
            : follow ? 'Автоповорот до 90°/с по цели, команда до 2% HID. Дорожная отдача выключена.'
            : percent === 0 ? 'Выход в заезде выключен. Доступны только импульсы.'
            : 'Множитель не ограничивает пик. Возможен резкий поворот.'
        drive.disabled = muted || sign.disabled || !sign.value || (!follow && percent === 0)
        drive.textContent = follow ? 'Включить доворот · A/D' : 'Включить в заезде'
        stopButton.hidden = !session
    }

    function clear() {
        followReady.checked = false
        ready.checked = false
        pulses.clear()
        strength.value = strength.defaultValue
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
        if (mode === 'follow' && !followReady.checked) return show('Проверьте направление оси, ход и центр руля.')
        if (!driver.reportValidity()) return
        const driverMaxNm = driverMaximum()
        const peakPercent = limit.valueAsNumber
        chart.reset()
        session = new AbortController()
        update()
        show('Подключение к базе…')
        download.hidden = true
        const timeout = window.setTimeout(() => stop('WebHID не отвечает'), 3500)
        let watchdog: number | undefined
        const settings = { mode, invert: sign.value === 'right', gainPercent: strength.valueAsNumber, peakPercent }
        const log = await runLiveForce(device, settings, session.signal,
            () => restriction(mode), readFrame, readPosition, message => {
                window.clearTimeout(timeout)
                window.clearTimeout(watchdog)
                watchdog = window.setTimeout(() => {
                    stop('Задержка WebHID')
                    show('WebHID не отвечает. Нажмите Torque Off.')
                }, 500)
                show(message)
            }, chart.record)
        chart.draw()
        window.clearTimeout(timeout)
        window.clearTimeout(watchdog)
        session = undefined
        followReady.checked = false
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
        } else if (isPulse(mode) || log.cleanup.length !== 3) {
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
    drive.onclick = event => start(event, keyboardSelected() ? 'follow' : 'drive')
    strength.oninput = update
    driver.oninput = limit.oninput = updateScale
    sign.onchange = update
    stopButton.onclick = () => stop('Ручная остановка')
    panel.ontoggle = () => {
        if (!panel.open) stop('Панель закрыта')
        updateAngles()
    }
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
    return { stop, update }
}
