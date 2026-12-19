import type { HidDevice } from './hidReport'

type InputReport = Event & { reportId: number, data: DataView }

function describeState(data: DataView) {
    const flags = data.getUint8(0)
    const effect = data.getUint8(1)
    return `Input 2 · Пауза ${flags & 1} · Приводы ${flags >> 1 & 1} · Защита ${flags >> 2 & 1} · ` +
        `Переключатель приводов ${flags >> 3 & 1} · Питание ${flags >> 4 & 1} · ` +
        `Воспроизведение ${effect & 1} · Блок ${effect >> 1}`
}

export class HidAccess {
    private phase: 'ready' | 'opening' | 'open' | 'closing' | 'closeFailed' | 'closed' | 'openFailed' = 'ready'
    private disconnected = false
    private requestedAt?: string
    private openedAt?: string
    private closedAt?: string
    private closeReason?: string
    private error?: string
    private input2Count = 0
    private input4Count = 0
    private invalidInputCount = 0
    private lastPidState = ''

    constructor(private readonly device: HidDevice,
        private readonly changed: (transition?: 'opened' | 'closed') => void) {}

    get active() {
        return this.phase === 'opening' || this.phase === 'open' ||
            this.phase === 'closing' || this.phase === 'closeFailed'
    }

    get closedByUser() {
        return this.phase === 'closed' && this.closeReason === 'user' && !this.error && !this.disconnected
    }

    get canOpen() {
        return this.phase === 'ready' && !this.disconnected && !this.device.opened
    }

    get canClose() {
        return this.phase === 'open' || this.phase === 'closeFailed' ||
            this.phase === 'opening' && !this.closeReason
    }

    private describePhase() {
        switch (this.phase) {
            case 'ready':
                if (this.disconnected) return ''
                return this.device.opened
                    ? 'Интерфейс уже открыт вне этой проверки.'
                    : 'Проверьте ввод Gamepad перед открытием.'
            case 'opening':
                return this.closeReason ? 'Закроем интерфейс сразу после открытия.' : 'Открытие интерфейса…'
            case 'open':
                return 'Интерфейс открыт без записи. Проверьте ввод Gamepad и закройте интерфейс.'
            case 'closing':
                return 'Закрытие интерфейса…'
            case 'closeFailed':
                return 'Не удалось закрыть интерфейс. Повторите закрытие.'
            case 'closed':
                return 'Интерфейс WebHID закрыт.'
            case 'openFailed':
                return 'Не удалось открыть интерфейс. Проверьте разрешения и другие программы.'
        }
    }

    summary() {
        return [
            this.describePhase(),
            this.disconnected && 'Выбранный интерфейс WebHID был отключён.',
            this.error,
            this.openedAt && `Input 2 · ${this.input2Count} · Input 4 · ${this.input4Count}`,
            this.invalidInputCount > 0 && `Некорректный размер · ${this.invalidInputCount}`,
            this.lastPidState && this.lastPidState + '. Эти флаги не подтверждают безопасность базы.',
            !this.active && this.phase !== 'closed' && (this.disconnected || this.requestedAt) &&
                'Сохраните протокол. Для новой проверки повторите выбор базы.',
        ].filter(Boolean).join('\n')
    }

    snapshot() {
        return {
            phase: this.phase, disconnected: this.disconnected,
            requestedAt: this.requestedAt, openedAt: this.openedAt, closedAt: this.closedAt,
            closeReason: this.closeReason, error: this.error,
            input2Count: this.input2Count, input4Count: this.input4Count,
            invalidInputCount: this.invalidInputCount, lastPidState: this.lastPidState,
        }
    }

    private onInput = (event: Event) => {
        if (this.phase !== 'open') return

        const { reportId, data } = event as InputReport
        if (reportId !== 2 && reportId !== 4) return
        if (data.byteLength !== 60) {
            this.invalidInputCount++
            return
        }

        if (reportId === 2) {
            this.input2Count++
            this.lastPidState = describeState(data)
        } else {
            this.input4Count++
        }
    }

    async open() {
        if (!this.canOpen) return

        this.requestedAt = new Date().toISOString()
        this.phase = 'opening'
        this.changed()
        try {
            await this.device.open()
        } catch (error) {
            this.phase = 'openFailed'
            this.error = String(error)
            this.changed()
            return
        }

        this.phase = 'open'
        this.openedAt = new Date().toISOString()
        if (this.closeReason) return this.close(this.closeReason)

        this.device.addEventListener('inputreport', this.onInput)
        this.changed('opened')
    }

    async close(reason: string) {
        if (!this.canClose) return

        this.closeReason ??= reason
        if (this.phase === 'opening') {
            this.changed()
            return
        }

        this.phase = 'closing'
        this.device.removeEventListener('inputreport', this.onInput)
        this.changed()
        try {
            await this.device.close()
        } catch (error) {
            this.error = 'Ошибка закрытия интерфейса. ' + String(error)
            if (this.device.opened) {
                this.phase = 'closeFailed'
                this.changed()
                return
            }
        }

        this.phase = 'closed'
        this.closedAt = new Date().toISOString()
        this.changed('closed')
    }

    disconnect(device: HidDevice) {
        if (device !== this.device) return

        this.disconnected = true
        if (this.canClose) void this.close('disconnect')
        else this.changed()
    }
}
