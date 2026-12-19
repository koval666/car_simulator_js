import type { HidDevice } from './hidReport'

type Stage = 'allocate' | 'readBlock' | 'writeZero' | 'release'
type Exchange = { stage: Stage, startedMs: number, completedMs?: number, error?: string }

export class HidBlockProbe {
    private state: 'pending' | 'completed' | 'failed' | 'cancelled' = 'pending'
    private readonly exchanges: Exchange[] = []
    private readonly origin = performance.now()
    private response?: number[]
    private block?: number
    private reason?: string

    get pending() { return this.state === 'pending' }

    snapshot() {
        return {
            state: this.state, reason: this.reason, block: this.block, blockLoad: this.response,
            exchanges: this.exchanges.map(exchange => ({ ...exchange })),
        }
    }

    summary() {
        if (this.pending) return 'Проверяем обмен с базой…'
        if (this.state === 'completed') {
            return `Блок ${this.block} · ноль и запрос освобождения отправлены. Запуска не было. Скачайте протокол.`
        }
        const warning = this.exchanges.some(item => item.stage === 'allocate') &&
            !this.exchanges.some(item => item.stage === 'release' && item.completedMs !== undefined)
            ? ' Состояние блока неизвестно. Оставьте Torque Off нажатой. Не повторяйте тест.' : ''
        return this.reason + warning + ' Скачайте протокол.'
    }

    cancel(reason: string) {
        if (!this.pending) return
        this.state = 'cancelled'
        this.reason = reason
    }

    private async exchange<T>(stage: Stage, operation: () => Promise<T>) {
        if (!this.pending) throw new Error('Проверка прервана.')
        const exchange: Exchange = { stage, startedMs: performance.now() - this.origin }
        this.exchanges.push(exchange)
        let result: T
        try {
            result = await operation()
        } catch (error) {
            if (this.pending) exchange.error = error instanceof Error ? error.message : 'Ошибка WebHID'
            throw error
        }
        if (!this.pending) throw new Error('Проверка прервана.')
        exchange.completedMs = performance.now() - this.origin
        return result
    }

    async run(device: HidDevice, available: () => boolean) {
        const check = () => {
            if (!this.pending || !device.opened || !available() || performance.now() - this.origin > 3000) {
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
