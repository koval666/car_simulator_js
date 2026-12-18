import type { HidDevice } from './hidReport'

const verifiedFirmware: readonly string[] = []

type InputReport = Event & { reportId: number, data: DataView }

function describeState(data: DataView) {
    if (data.byteLength !== 60) return 'Некорректный размер Input 2.'

    const flags = data.getUint8(0)
    const effect = data.getUint8(1)
    return `Input 2 · Пауза ${flags & 1} · Приводы ${flags >> 1 & 1} · Защита ${flags >> 2 & 1} · ` +
        `Переключатель приводов ${flags >> 3 & 1} · Питание ${flags >> 4 & 1} · ` +
        `Воспроизведение ${effect & 1} · Блок ${effect >> 1}`
}

export class HidAccess {
    private phase: 'closed' | 'opening' | 'open' | 'closing' = 'closed'
    private disconnected = false
    private closeRequested = false
    message = ''
    lastInput = ''

    constructor(private readonly device: HidDevice, private readonly changed: () => void) {}

    get active() {
        return this.phase !== 'closed'
    }

    get canClose() {
        return this.phase === 'open' || this.phase === 'opening' && !this.closeRequested
    }

    openingBlocker(firmware: string) {
        if (this.disconnected) return 'База отключена. Повторите выбор устройства.'
        if (this.active) return ''
        if (this.device.opened) return 'Интерфейс уже открыт вне этой проверки.'
        if (!firmware) return 'Версия прошивки неизвестна. Доступно только описание.'
        if (!verifiedFirmware.includes(firmware)) {
            return 'Связь прошивки с этим описанием не подтверждена. Ручной ввод версии не разрешает открытие.'
        }
        return ''
    }

    private onInput = (event: Event) => {
        const { reportId, data } = event as InputReport
        if (reportId !== 2) return

        const state = describeState(data)
        if (state === this.lastInput) return
        this.lastInput = state
        this.changed()
    }

    async open(firmware: string) {
        if (this.active || this.openingBlocker(firmware)) return

        this.closeRequested = false
        this.phase = 'opening'
        this.message = 'Открытие интерфейса…'
        this.lastInput = ''
        this.changed()
        this.device.addEventListener('inputreport', this.onInput)
        try {
            await this.device.open()
        } catch (error) {
            this.device.removeEventListener('inputreport', this.onInput)
            this.phase = 'closed'
            this.message = 'Не удалось открыть интерфейс. Проверьте разрешения и другие программы. ' + String(error)
            this.changed()
            return
        }

        this.phase = 'open'
        if (this.closeRequested) return this.close()

        this.message = 'Интерфейс открыт без записи. Проверьте ввод Gamepad и закройте интерфейс.'
        this.changed()
    }

    async close() {
        if (this.phase === 'opening') {
            this.closeRequested = true
            this.message = 'Ожидаем завершения открытия для закрытия интерфейса.'
            this.changed()
            return
        }
        if (this.phase !== 'open') return

        this.phase = 'closing'
        this.message = 'Закрытие интерфейса…'
        this.changed()
        this.device.removeEventListener('inputreport', this.onInput)
        try {
            await this.device.close()
            this.phase = 'closed'
            this.message = 'Интерфейс закрыт.'
        } catch (error) {
            this.phase = this.device.opened ? 'open' : 'closed'
            this.message = 'Ошибка закрытия интерфейса. ' + String(error)
        }
        this.changed()
    }

    disconnect(device: HidDevice) {
        if (device !== this.device) return
        this.disconnected = true
        void this.close()
        this.changed()
    }
}
