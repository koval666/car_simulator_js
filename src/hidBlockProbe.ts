import type { HidDevice } from './hidReport'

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
    private response?: number[]
    private block?: number
    private reason?: string

    get pending() { return this.state === 'pending' }

    snapshot() {
        return {
            state: this.state, reason: this.reason, block: this.block, blockLoad: this.response?.slice(),
            blockMemory: this.exchanges.length ? 'unknown' : 'notRequested',
            exchanges: this.exchanges.map(exchange => ({ ...exchange })),
        }
    }

    summary() {
        if (this.pending) return 'Проверяем обмен с базой…'
        if (this.state === 'completed') {
            return `Блок ${this.block} · WebHID завершил запись нуля и запрос освобождения. ` +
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
                await this.exchange('allocate', () => device.sendFeatureReport(5, new Uint8Array([1, 0, 0, 0])))
                check()
                const reply = await this.exchange('readBlock', () => device.receiveFeatureReport(6))
                check()
                if (reply.byteLength !== 5 || reply.getUint8(0) !== 6) {
                    throw new Error('Неожиданный формат ответа PID Block Load.')
                }
                this.response = Array.from(new Uint8Array(reply.buffer, reply.byteOffset, reply.byteLength))
                const block = reply.getUint8(1)
                if (reply.getUint8(2) !== 1 || block < 1 || block > 40) {
                    throw new Error('База не подтвердила выделение блока.')
                }
                this.block = block
                const zero = new Uint8Array(60)
                zero[0] = block
                const release = new Uint8Array(60)
                release[0] = block
                try {
                    await this.exchange('writeZero', () => device.sendReport(5, zero))
                } finally {
                    check()
                    await this.exchange('release', () => device.sendReport(11, release))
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
