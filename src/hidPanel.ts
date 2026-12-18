import { requestHidReport } from './hidReport'

export function setupHidPanel() {
    const scan = document.querySelector<HTMLButtonElement>('#hid-scan')!
    const message = document.getElementById('hid-message')!
    const result = document.getElementById('hid-result')!
    const report = document.querySelector<HTMLTextAreaElement>('#hid-report')!
    const copy = document.querySelector<HTMLButtonElement>('#hid-copy')!
    const download = document.querySelector<HTMLAnchorElement>('#hid-download')!

    if (!window.isSecureContext || !('hid' in navigator)) {
        scan.disabled = true
        message.textContent = window.isSecureContext
            ? 'WebHID недоступен. Откройте игру в Chrome на ПК и проверьте разрешения браузера.'
            : 'WebHID требует HTTPS или localhost. При пробросе порта откройте игру через http://localhost с локальным портом туннеля.'
        return
    }

    scan.onclick = async () => {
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
            const data = await requestHidReport()
            if (!data) {
                message.textContent = 'Устройство не выбрано. Если базы нет в списке, проверьте USB и разрешения WebHID.'
                return
            }

            message.textContent = data.summary
            report.value = data.json
            download.href = URL.createObjectURL(new Blob([data.json], { type: 'application/json' }))
            result.hidden = false
        } catch (error) {
            message.textContent = error instanceof DOMException && error.name === 'NotAllowedError'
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
