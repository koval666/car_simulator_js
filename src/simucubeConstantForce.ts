import type { HidDevice } from './hidReport'

type Phase = 'idle' | 'requested' | 'received' | 'allocated' | 'releaseOnly' | 'closed'

export class SimucubeConstantForce {
    private phase: Phase = 'idle'
    private block?: number
    private response?: number[]
    private reply?: DataView

    constructor(private readonly device: HidDevice) {}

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
        if (reply.byteLength !== 5 || reply.getUint8(0) !== 6) {
            throw new Error('Неожиданный формат ответа PID Block Load.')
        }
        this.response = Array.from(new Uint8Array(reply.buffer, reply.byteOffset, reply.byteLength))
        const block = reply.getUint8(1)
        if (reply.getUint8(2) !== 1 || block < 1 || block > 40) {
            throw new Error('База не подтвердила выделение блока.')
        }
        this.block = block
        this.phase = 'allocated'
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
            this.phase = 'releaseOnly'
        }
    }

    release() {
        this.requirePhase('releaseOnly')
        return this.device.sendReport(11, this.blockReport())
    }
}
