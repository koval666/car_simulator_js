import type { HidDevice } from './hidReport'
import { SimucubeConstantForce } from './simucubeConstantForce'

type Stage = 'allocate' | 'readBlock' | 'writeZero' | 'release'
type Exchange = {
    stage: Stage
    startedMs: number
    browserResult: 'pending' | 'fulfilled' | 'rejected'
    completedMs?: number
    rejectedMs?: number
    late?: boolean
    error?: string
}

export class HidBlockProbe {
    static readonly timeoutMs = 3000
    private state: 'pending' | 'completed' | 'failed' | 'cancelled' = 'pending'
    private readonly exchanges: Exchange[] = []
    private readonly origin = performance.now()
    private adapter?: SimucubeConstantForce
    private reason?: string

    get pending() { return this.state === 'pending' }

    snapshot() {
        return {
            state: this.state, reason: this.reason, ...this.adapter?.snapshot(),
            blockMemory: this.exchanges.length ? 'unknown' : 'notRequested',
            exchanges: this.exchanges.map(exchange => ({ ...exchange })),
        }
    }

    summary() {
        if (this.pending) return 'Проверяем обмен с базой…'
        if (this.state === 'completed') {
            return `Блок ${this.adapter?.snapshot().block} · WebHID завершил запись нуля и запрос освобождения. ` +
                'Освобождение блока не подтверждено. Запуска не было. Скачайте протокол.'
        }
        const warning = this.exchanges.length
            ? ' Состояние блока неизвестно. Оставьте Torque Off нажатой. Не повторяйте тест.' : ''
        return this.reason + warning + ' Скачайте протокол.'
    }

    cancel(reason: string) {
        if (!this.pending) return
        this.state = 'cancelled'
        this.reason = reason
    }

    private checkTimeoutAndGetElapsedMs() {
        const elapsed = performance.now() - this.origin
        if (elapsed >= HidBlockProbe.timeoutMs) this.cancel('Истекло время ожидания WebHID.')
        return elapsed
    }

    private async exchange<T>(stage: Stage, operation: () => Promise<T>) {
        const startedMs = this.checkTimeoutAndGetElapsedMs()
        if (!this.pending) throw new Error('Проверка прервана.')

        const exchange: Exchange = { stage, startedMs, browserResult: 'pending' }
        this.exchanges.push(exchange)
        try {
            const result = await operation()
            exchange.completedMs = this.checkTimeoutAndGetElapsedMs()
            exchange.browserResult = 'fulfilled'
            return result
        } catch (error) {
            exchange.rejectedMs = this.checkTimeoutAndGetElapsedMs()
            exchange.browserResult = 'rejected'
            exchange.error = error instanceof Error ? error.message : 'Ошибка WebHID'
            throw error
        } finally {
            if (!this.pending) exchange.late = true
        }
    }

    async run(device: HidDevice, available: () => boolean) {
        if (this.adapter || !this.pending) return
        const adapter = this.adapter = new SimucubeConstantForce(device)
        const check = () => {
            this.checkTimeoutAndGetElapsedMs()
            if (!this.pending || !device.opened || !available()) {
                throw new Error('Условия проверки изменились или истекло время ожидания.')
            }
        }
        try {
            await navigator.locks.request('car-simulator-ffb', { ifAvailable: true }, async lock => {
                if (!lock) throw new Error('FFB занят в другой вкладке.')
                check()
                await this.exchange('allocate', () => adapter.allocate())
                check()
                await this.exchange('readBlock', () => adapter.readBlock())
                check()
                adapter.acceptBlock()
                try {
                    await this.exchange('writeZero', () => adapter.writeZero())
                } finally {
                    check()
                    await this.exchange('release', () => adapter.release())
                }
                check()
                this.state = 'completed'
            })
        } catch (error) {
            if (!this.pending) return
            this.state = 'failed'
            this.reason = error instanceof Error ? error.message : 'Ошибка WebHID.'
        }
    }
}
