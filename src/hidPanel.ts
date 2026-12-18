import { HidAccess } from './hidAccess'
import { type HidDevice, type HidNavigator, requestHidReport } from './hidReport'
import './hidPanel.css'

declare const __GAME_VERSION__: string

function describeGamepads() {
    try {
        return Array.from(navigator.getGamepads()).flatMap(pad => pad?.connected ? [{
            index: pad.index, id: pad.id, axes: pad.axes.length, buttons: pad.buttons.length,
        }] : [])
    } catch {
        return null
    }
}

function downloadProtocol(data: object) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
    link.download = 'ffb-protocol.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function setupHidPanel() {
    const scan = document.querySelector<HTMLButtonElement>('#hid-scan')!
    const message = document.getElementById('hid-message')!
    const result = document.getElementById('hid-result')!
    const report = document.querySelector<HTMLTextAreaElement>('#hid-report')!
    const copy = document.querySelector<HTMLButtonElement>('#hid-copy')!
    const download = document.querySelector<HTMLAnchorElement>('#hid-download')!
    const form = document.querySelector<HTMLFormElement>('#hid-protocol form')!
    const firmware = document.querySelector<HTMLInputElement>('#hid-firmware')!
    const open = document.querySelector<HTMLButtonElement>('#hid-open')!
    const close = document.querySelector<HTMLButtonElement>('#hid-close')!
    const status = document.getElementById('hid-access')!
    const version = typeof __GAME_VERSION__ === 'string' ? __GAME_VERSION__ : 'неизвестна'
    let access: HidAccess | undefined

    document.getElementById('hid-version')!.textContent = version
    form.onsubmit = event => event.preventDefault()
    document.getElementById('hid-export')!.onclick = () => downloadProtocol({
        savedAt: new Date().toISOString(),
        gameVersion: version,
        ...Object.fromEntries(new FormData(form)),
        gamepads: describeGamepads(),
        diagnostics: message.textContent,
        access: status.textContent,
        webhid: report.value ? JSON.parse(report.value) : null,
    })

    const hid = (navigator as HidNavigator).hid
    if (!window.isSecureContext || !hid) {
        scan.disabled = true
        message.textContent = window.isSecureContext
            ? 'WebHID недоступен. Откройте игру в Chrome на ПК и проверьте разрешения браузера.'
            : 'WebHID требует HTTPS или localhost. При пробросе порта откройте игру через http://localhost с локальным портом туннеля.'
        return
    }

    function showAccess() {
        const blocker = access?.openingBlocker(firmware.value.trim()) ?? 'Открытие заблокировано.'
        scan.disabled = firmware.readOnly = !!access?.active
        open.disabled = !!blocker || !!access?.active
        close.disabled = !access?.canClose
        status.textContent = [blocker, access?.message, access?.lastInput].filter(Boolean).join('\n')
    }

    firmware.oninput = () => {
        if (!result.hidden) showAccess()
    }
    open.onclick = () => access?.open(firmware.value.trim())
    close.onclick = () => access?.close()
    hid.addEventListener('disconnect', event => access?.disconnect((event as Event & { device: HidDevice }).device))
    document.getElementById('calibration')!.addEventListener('close', () => access?.close())
    window.addEventListener('pagehide', () => access?.close())
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) void access?.close()
    })

    scan.onclick = async () => {
        access = undefined
        status.textContent = ''
        scan.disabled = true
        result.hidden = true
        report.value = ''
        if (download.hasAttribute('href')) {
            URL.revokeObjectURL(download.href)
            download.removeAttribute('href')
        }
        message.textContent = 'Выберите рулевую базу в окне Chrome.'
        copy.textContent = 'Скопировать JSON'
        try {
            const data = await requestHidReport(hid)
            if (!data) {
                message.textContent = 'Устройство не выбрано. Если базы нет в списке, проверьте USB и разрешения WebHID.'
                return
            }

            message.textContent = data.summary
            if (data.matchedDevice) access = new HidAccess(data.matchedDevice, showAccess)
            showAccess()
            report.value = data.json
            download.href = URL.createObjectURL(new Blob([data.json], { type: 'application/json' }))
            result.hidden = false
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
