import type { HidDevice } from './hidReport'

type Phase = 'idle' | 'requested' | 'received' | 'allocated' | 'live' | 'releaseOnly' | 'closed'
export const hidFullScale = 10000
export type ProbeMode = 'allocationOnly' | 'writeZero'

export function describeBlockLoad(bytes: number[]) {
    if (bytes.length !== 5 || bytes[0] !== 6 ||
        !bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
        return { error: 'Неожиданный формат ответа PID Block Load.' }
    }
    const [, index, status, low, high] = bytes
    const availableBytes = low + high * 256
    const error = status === 2 ? 'Block Load Full · база отказала в выделении блока.'
        : status === 3 ? 'Block Load Error · ошибка выделения блока.'
        : status !== 1 ? 'Неизвестный статус PID Block Load.'
        : index < 1 || index > 40 ? 'Номер блока вне диапазона 1–40.' : undefined
    return { status, availableBytes, error, block: error ? undefined : index }
}

export class SimucubeConstantForce {
    private phase: Phase = 'idle'
    private block?: number
    private response?: number[]
    private reply?: DataView

    constructor(private readonly device: HidDevice, private readonly mode: ProbeMode | 'live') {}

    snapshot() {
        return { block: this.block, blockLoad: this.response?.slice() }
    }

    private requirePhase(expected: Phase) {
        if (this.phase !== expected || !this.device.opened) throw new Error('Недоступная операция Constant Force.')
        this.phase = 'closed'
    }

    async allocate() {
        this.requirePhase('idle')
        await this.device.sendFeatureReport(5, new Uint8Array([1, 0, 0, 0]))
        this.phase = 'requested'
    }

    async readBlock() {
        this.requirePhase('requested')
        this.reply = await this.device.receiveFeatureReport(6)
        this.phase = 'received'
    }

    acceptBlock() {
        this.requirePhase('received')
        const reply = this.reply!
        if (reply.byteLength !== 5) {
            throw new Error('Неожиданный формат ответа PID Block Load.')
        }
        this.response = Array.from(new Uint8Array(reply.buffer, reply.byteOffset, reply.byteLength))
        const { block, error } = describeBlockLoad(this.response)
        if (block === undefined) throw new Error(error)
        this.block = block
        this.phase = this.mode === 'allocationOnly' ? 'releaseOnly' : 'allocated'
    }

    private blockReport() {
        const data = new Uint8Array(60)
        data[0] = this.block!
        return data
    }

    async writeZero() {
        this.requirePhase('allocated')
        try {
            await this.device.sendReport(5, this.blockReport())
        } finally {
            this.phase = this.mode === 'live' ? 'live' : 'releaseOnly'
        }
    }

    private checkLiveBlock() {
        if (this.phase !== 'live' || !this.device.opened) throw new Error('Блок не готов.')
    }

    configure(durationMs: 50 | 100) {
        this.checkLiveBlock()
        const data = this.blockReport()
        data[1] = 1
        data[2] = durationMs
        data[8] = 255
        data[10] = 2
        data[11] = 45
        return this.device.sendReport(1, data)
    }

    setMagnitude(units: number) {
        this.checkLiveBlock()
        if (!Number.isInteger(units) || Math.abs(units) > hidFullScale) {
            throw new Error('Недопустимая команда усилия.')
        }
        const data = this.blockReport()
        new DataView(data.buffer).setInt16(1, units, true)
        return this.device.sendReport(5, data)
    }

    start() {
        this.checkLiveBlock()
        const data = this.blockReport()
        data[1] = data[2] = 1
        return this.device.sendReport(10, data)
    }

    stop() {
        this.requirePhase('live')
        this.phase = 'releaseOnly'
        const data = this.blockReport()
        data[1] = 3
        return this.device.sendReport(10, data)
    }

    release() {
        this.requirePhase('releaseOnly')
        return this.device.sendReport(11, this.blockReport())
    }
}
