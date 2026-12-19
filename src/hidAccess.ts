import type { HidDevice } from './hidReport'
import { HidBlockProbe } from './hidBlockProbe'
import type { ProbeMode } from './simucubeConstantForce'

type InputReport = Event & { reportId: number, data: DataView }

function readPool(data: DataView) {
    const offset = data.byteLength === 5 && data.getUint8(0) === 7 ? 1 : 0
    if (data.byteLength - offset !== 4) throw new Error('Неожиданный размер или номер отчёта PID Pool')

    const flags = data.getUint8(offset + 3)
    return {
        ramPoolBytes: data.getUint16(offset, true),
        maxSimultaneousEffects: data.getUint8(offset + 2),
        deviceManaged: !!(flags & 1),
        sharedBlocks: !!(flags & 2),
        includesReportId: offset === 1,
    }
}

type PoolRead = { state: 'pending' | 'cancelled' } |
    { state: 'failed', reason: string } |
    { state: 'received', pool: ReturnType<typeof readPool> }

function describePool(result?: PoolRead) {
    if (!result) return ''
    if (result.state === 'failed') return 'PID Pool · ' + result.reason
    if (result.state === 'received') {
        const { ramPoolBytes, maxSimultaneousEffects, deviceManaged } = result.pool
        return `PID Pool · ${ramPoolBytes} байт · одновременно до ${maxSimultaneousEffects} эффектов · ` +
            (deviceManaged ? 'памятью управляет база' : 'памятью управляет компьютер')
    }
    return result.state === 'pending' ? 'Чтение PID Pool…' : 'Чтение PID Pool прервано.'
}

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
    private playbackObserved = false
    private poolRead?: PoolRead
    private probe?: HidBlockProbe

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

    get canReadPool() {
        return this.phase === 'open' && this.device.opened && !this.disconnected && !this.poolRead
    }

    get canProbe() {
        if (this.phase !== 'open' || this.disconnected || !this.device.opened || this.probe ||
            this.poolRead?.state !== 'received' || !navigator.locks || this.invalidInputCount || this.playbackObserved) return false
        const pool = this.poolRead.pool
        return pool.includesReportId && pool.deviceManaged && pool.sharedBlocks &&
            pool.maxSimultaneousEffects === 13 && pool.ramPoolBytes === 65535
    }

    get probePending() { return this.probe?.pending ?? false }

    cancelProbe(reason: string) {
        if (!this.probe?.pending) return
        this.probe.cancel(reason)
        this.changed()
    }

    async requestProbe(mode: ProbeMode, available: () => boolean) {
        if (!this.canProbe || !available()) return
        this.probe = new HidBlockProbe(mode)
        this.changed()
        const timeout = window.setTimeout(() => this.cancelProbe('Истекло время ожидания WebHID.'), HidBlockProbe.timeoutMs)
        try {
            await this.probe.run(this.device, () =>
                this.phase === 'open' && !this.disconnected && !this.invalidInputCount && !this.playbackObserved && available())
        } finally {
            window.clearTimeout(timeout)
            this.changed()
        }
    }

    async requestPool() {
        if (!this.canReadPool) return
        this.poolRead = { state: 'pending' }
        this.changed()
        let result: PoolRead
        try {
            const report = await this.device.receiveFeatureReport(7)
            result = { state: 'received', pool: readPool(report) }
        } catch (error) {
            result = { state: 'failed', reason: error instanceof Error ? error.message : 'Ошибка чтения' }
        }
        if (this.poolRead.state !== 'pending') return
        this.poolRead = result
        this.changed()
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
                return this.probe ? 'Интерфейс открыт.' : 'Интерфейс открыт без записи. Проверьте ввод Gamepad.'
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
            describePool(this.poolRead),
            this.probe?.summary(),
            this.poolRead?.state === 'received' && this.phase === 'open' && !this.probe && !this.canProbe &&
                (this.playbackObserved ? 'Получен признак воспроизведения. Запись заблокирована.' :
                    'Запись недоступна. Проверьте формат отчётов, совпадение PID Pool и доступность Web Locks.'),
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
            pidPool: structuredClone(this.poolRead ?? null),
            blockProbe: this.probe?.snapshot() ?? null,
            playbackObserved: this.playbackObserved,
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
            if (this.invalidInputCount === 1) this.changed()
            return
        }

        if (reportId === 2) {
            this.input2Count++
            this.lastPidState = describeState(data)
            if (!this.playbackObserved && (data.getUint8(1) & 1)) {
                this.playbackObserved = true
                this.changed()
            }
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
        this.probe?.cancel('Интерфейс закрывается.')
        if (this.poolRead?.state === 'pending') this.poolRead = { state: 'cancelled' }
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
