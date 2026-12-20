import { readGamepads } from '../../input/gamepad'
import type { ProfileObservation } from '../../input/wheel/wheelInput'
import { HidAccess } from '../../ffb/hid/hidAccess'
import type { ProbeMode } from '../../ffb/hid/simucubeConstantForce'
import { diagnoseProtocol } from '../../ffb/hid/hidDiagnostics'
import { setupHidEnvironment } from '../../ffb/hid/hidEnvironment'
import { createHidObservation } from '../../ffb/hid/hidObservation'
import { type HidDevice, type HidNavigator, requestHidReport } from '../../ffb/hid/hidReport'
import './hidPanel.css'

declare const __GAME_VERSION__: string

function describeGamepads() {
    return readGamepads()?.map(pad => ({
        index: pad.index, id: pad.id, axes: pad.axes.length, buttons: pad.buttons.length,
    })) ?? null
}

function downloadProtocol(data: object) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
    link.download = 'ffb-protocol.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function createProtocolDiagnostics(snapshot: () => object) {
    const section = document.createElement('div')
    const actions = document.createElement('div')
    actions.className = 'wheel-actions'
    const analyze = document.createElement('button')
    analyze.type = 'button'
    analyze.id = 'hid-analyze'
    analyze.textContent = 'Проверить текущий протокол'
    const label = document.createElement('label')
    label.textContent = 'Открыть JSON на этом ПК'
    const file = document.createElement('input')
    file.id = 'hid-import'
    file.type = 'file'
    file.accept = '.json,application/json'
    label.append(file)
    actions.append(analyze, label)
    const result = document.createElement('p')
    result.id = 'hid-diagnostics'
    section.append(actions, result)

    let revision = 0
    function showCurrent(data: object) {
        revision++
        result.textContent = 'Текущий снимок\n' + diagnoseProtocol(data)
    }

    analyze.onclick = () => showCurrent(snapshot())
    file.onchange = async () => {
        const selected = file.files?.[0]
        if (!selected) return
        file.value = ''
        const request = ++revision
        if (selected.size > 8 * 1024 * 1024) {
            result.textContent = 'Для локального разбора выберите протокол до 8 МиБ.'
            return
        }
        result.textContent = 'Чтение протокола…'
        try {
            const json = await selected.text()
            if (revision === request) result.textContent = 'Из файла · ' + selected.name + '\n' + diagnoseProtocol(JSON.parse(json))
        } catch {
            if (revision === request) result.textContent = 'Не удалось прочитать JSON. Выберите файл ffb-protocol.json.'
        }
    }
    document.getElementById('hid-export')!.onclick = () => {
        const data = snapshot()
        downloadProtocol(data)
        showCurrent(data)
    }
    return section
}

export function setupHidPanel(startProfileObservation: () => ProfileObservation) {
    const dialog = document.querySelector<HTMLDialogElement>('#calibration')!
    const scan = document.querySelector<HTMLButtonElement>('#hid-scan')!
    const message = document.getElementById('hid-message')!
    const result = document.getElementById('hid-result')!
    const description = document.querySelector<HTMLDetailsElement>('#hid-description')!
    const report = document.querySelector<HTMLTextAreaElement>('#hid-report')!
    const copy = document.querySelector<HTMLButtonElement>('#hid-copy')!
    const download = document.querySelector<HTMLAnchorElement>('#hid-download')!
    const form = document.querySelector<HTMLFormElement>('#hid-protocol form')!
    setupHidEnvironment(form)

    const open = document.querySelector<HTMLButtonElement>('#hid-open')!
    const pool = document.querySelector<HTMLButtonElement>('#hid-pool')!
    const probe = document.querySelector<HTMLFieldSetElement>('#hid-probe')!
    const confirmOff = document.querySelector<HTMLInputElement>('#hid-confirm-off')!
    const confirmAllocation = document.querySelector<HTMLInputElement>('#hid-confirm-allocation')!
    const allocate = document.querySelector<HTMLButtonElement>('#hid-allocate')!
    const runProbe = document.querySelector<HTMLButtonElement>('#hid-probe-run')!
    const probeNote = document.getElementById('hid-probe-note')!
    let attempted = false
    const close = document.querySelector<HTMLButtonElement>('#hid-close')!
    const status = document.getElementById('hid-access')!
    const activity = document.getElementById('hid-observation')!
    const version = typeof __GAME_VERSION__ === 'string' ? __GAME_VERSION__ : 'неизвестна'
    let access: HidAccess | undefined
    let observation: ReturnType<typeof createHidObservation> | undefined
    let timer: number | undefined
    let selectionInterrupted = false

    document.getElementById('hid-version')!.textContent = version
    form.onsubmit = event => event.preventDefault()
    const diagnostics = createProtocolDiagnostics(() => ({
        savedAt: new Date().toISOString(),
        gameVersion: version,
        ...Object.fromEntries(new FormData(form)),
        gamepads: describeGamepads(),
        diagnostics: message.textContent,
        access: access?.summary() ?? '',
        hidSession: access?.snapshot() ?? null,
        gamepadObservation: observation?.snapshot() ?? null,
        webhid: report.value ? JSON.parse(report.value) : null,
    }))
    document.getElementById('hid-protocol')!.before(diagnostics)

    const hid = (navigator as HidNavigator).hid
    if (!window.isSecureContext || !hid) {
        scan.disabled = true
        message.textContent = window.isSecureContext
            ? 'WebHID недоступен. Откройте игру в Chrome на ПК и проверьте разрешения браузера.'
            : 'WebHID требует HTTPS или localhost. При пробросе порта откройте игру через http://localhost с локальным портом туннеля.'
        return
    }

    function showMeasurements() {
        const state = access?.summary() ?? ''
        const gamepads = attempted ? '' : observation?.summary() ?? ''
        if (status.textContent !== state) status.textContent = state
        if (activity.textContent !== gamepads) activity.textContent = gamepads
    }

    function clearConfirmation() {
        confirmOff.checked = confirmAllocation.checked = false
    }

    function available(mode: ProbeMode) {
        const confirmed = mode === 'writeZero' ? confirmOff.checked : confirmAllocation.checked
        return dialog.open && !document.hidden && document.hasFocus() && confirmed
    }

    function updateProbe() {
        probe.hidden = attempted || !access?.canProbe
        runProbe.disabled = probe.hidden || !available('writeZero')
        allocate.disabled = probe.hidden || !available('allocationOnly')
        probeNote.hidden = !attempted || !!access?.probePending
    }

    function showAccess(transition?: 'opened' | 'closed') {
        if (transition === 'opened') observation?.opened()
        if (transition === 'closed') observation?.closed(!!access?.closedByUser)
        scan.disabled = attempted || !!access?.active
        open.disabled = !access?.canOpen
        pool.disabled = !access?.canReadPool
        close.disabled = !access?.canClose
        updateProbe()
        showMeasurements()
    }

    function stopPolling() {
        window.clearInterval(timer)
        timer = undefined
    }

    function startPolling() {
        if (!observation || !dialog.open || document.hidden || timer !== undefined) return

        timer = window.setInterval(() => {
            if (!dialog.open || document.hidden) return
            observation?.poll()
            showMeasurements()
        }, 100)
    }

    function interrupt(reason: string) {
        clearConfirmation()
        selectionInterrupted = true
        observation?.interrupt()
        stopPolling()
        void access?.close(reason)
    }

    open.onclick = () => {
        if (dialog.open && !document.hidden) void access?.open()
    }
    close.onclick = () => access?.close('user')
    pool.onclick = () => {
        if (dialog.open && !document.hidden) void access?.requestPool()
    }
    function requestProbe(event: Event, mode: ProbeMode) {
        if (!event.isTrusted || attempted || !access?.canProbe || !available(mode)) return
        attempted = true
        void access.requestProbe(mode, () => available(mode))
    }
    confirmOff.onchange = confirmAllocation.onchange = updateProbe
    runProbe.onclick = event => requestProbe(event, 'writeZero')
    allocate.onclick = event => requestProbe(event, 'allocationOnly')
    window.addEventListener('blur', () => {
        clearConfirmation()
        access?.cancelProbe('Окно потеряло фокус.')
        updateProbe()
    })
    hid.addEventListener('disconnect', event => access?.disconnect((event as Event & { device: HidDevice }).device))
    dialog.addEventListener('close', () => interrupt('dialogClosed'))
    dialog.addEventListener('toggle', startPolling)
    window.addEventListener('pagehide', () => interrupt('pageHidden'))
    window.addEventListener('pageshow', startPolling)
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) interrupt('visibilityLost')
        else startPolling()
    })

    scan.onclick = async () => {
        if (scan.disabled || !dialog.open || document.hidden) return

        stopPolling()
        selectionInterrupted = false
        clearConfirmation()
        access = undefined
        observation = undefined
        scan.disabled = open.disabled = pool.disabled = close.disabled = true
        result.hidden = description.hidden = true
        description.open = false
        report.value = ''
        if (download.hasAttribute('href')) {
            URL.revokeObjectURL(download.href)
            download.removeAttribute('href')
        }
        message.textContent = 'Выберите рулевую базу в окне Chrome.'
        copy.textContent = 'Скопировать JSON'
        try {
            const data = await requestHidReport(hid)
            if (selectionInterrupted || !dialog.open || document.hidden) {
                message.textContent = 'Выбор прерван. Повторите диагностику.'
                return
            }
            if (!data) {
                message.textContent = 'Устройство не выбрано. Если базы нет в списке, проверьте USB и разрешения WebHID.'
                return
            }

            message.textContent = data.summary
            report.value = data.json
            download.href = URL.createObjectURL(new Blob([data.json], { type: 'application/json' }))
            description.hidden = false
            if (!data.matchedDevice) return

            access = new HidAccess(data.matchedDevice, showAccess)
            observation = createHidObservation(startProfileObservation())
            observation.begin()
            showAccess()
            result.hidden = false
            startPolling()
        } catch (error) {
            message.textContent = error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)
                ? 'Доступ не предоставлен. Проверьте разрешение на HID-устройства в настройках сайта.'
                : 'Не удалось получить описание WebHID. ' + String(error)
        } finally {
            scan.disabled = false
        }
    }

    copy.onclick = async () => {
        const json = report.value
        try {
            await navigator.clipboard.writeText(json)
            if (json === report.value) copy.textContent = 'Скопировано'
        } catch {
            if (json !== report.value) return
            report.select()
            copy.textContent = 'Нажмите Ctrl+C'
        }
    }
}
