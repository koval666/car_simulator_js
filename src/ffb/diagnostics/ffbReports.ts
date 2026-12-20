import { nowMs } from '../../simulation/clock'
import { assertVirtualMagnitude, VirtualWheel } from './virtualWheel'

type Report = {
    kind: 'Feature' | 'Output'
    id: number
    data: Uint8Array
}

const blockCount = 40
export const virtualEncoding = Object.freeze({
    hardwareVerified: false,
    constantForce: 1,
    start: 1,
    stop: 3,
    allocated: 1,
    full: 2,
    durationMs: 50,
    loops: 1,
    gain: 255,
    triggerPlaceholder: 1,
    triggerSimulated: false,
    axisXBit: 1,
})

const { constantForce, start, stop, allocated, full, durationMs } = virtualEncoding

function feature(id: 5 | 6, ...fields: number[]): Report {
    const data = new Uint8Array(4)
    data.set(fields)
    return { kind: 'Feature', id, data }
}

function output(id: 1 | 5 | 10 | 11, block: number): Report {
    const data = new Uint8Array(60)
    data[0] = block
    return { kind: 'Output', id, data }
}

function allocatedBlock(reply: Report) {
    if (reply.kind !== 'Feature' || reply.id !== 6 || reply.data.length !== 4) {
        throw new Error('Неожиданный ответ на создание эффекта')
    }

    const [block, status] = reply.data
    if (status === full) throw new Error('Нет свободного блока эффекта')
    if (status !== allocated || block < 1 || block > blockCount) throw new Error('Блок эффекта не выделен')
    return block
}

function definition(block: number) {
    const report = output(1, block)
    report.data[1] = constantForce
    new DataView(report.data.buffer).setUint16(2, durationMs, true)
    report.data[8] = virtualEncoding.gain
    report.data[9] = virtualEncoding.triggerPlaceholder
    report.data[10] = virtualEncoding.axisXBit
    return report
}

function magnitude(block: number, value: number) {
    assertVirtualMagnitude(value)

    const report = output(5, block)
    new DataView(report.data.buffer).setInt16(1, value, true)
    return report
}

function operation(block: number, action: typeof start | typeof stop) {
    const report = output(10, block)
    report.data[1] = action
    report.data[2] = action === start ? virtualEncoding.loops : 0
    return report
}

const blocks = new Map<number, MemoryEffect>()

function blockLoad() {
    for (let id = 1; id <= blockCount; id++) {
        if (!blocks.has(id)) return feature(6, id, allocated)
    }
    return feature(6, 0, full)
}

export class MemoryEffect {
    private readonly block: number
    private readonly wheel = new VirtualWheel()
    private readonly setup: Report[]
    private readonly operations: (Report & { atMs: number })[] = []

    constructor() {
        const create = feature(5, constantForce)
        const reply = blockLoad()
        this.block = allocatedBlock(reply)
        this.setup = [create, reply, definition(this.block)]
        blocks.set(this.block, this)
    }

    private receiveBefore(validUntilMs: number) {
        if (blocks.get(this.block) !== this) throw new Error('Эффект освобождён')
        const now = nowMs()
        if (!Number.isFinite(validUntilMs) || now >= validUntilMs) throw new Error('Просроченная команда')
        return now
    }

    private record(atMs: number, report: Report) {
        this.operations.push({ ...report, atMs })
        if (this.operations.length > 1000) this.operations.shift()
    }

    async setMagnitude(value: number, validUntilMs: number) {
        const report = magnitude(this.block, value)
        const atMs = this.receiveBefore(validUntilMs)
        this.wheel.setMagnitude(atMs, value)
        this.record(atMs, report)
    }

    async start(validUntilMs: number, renewByMs: number | null) {
        const startMs = this.receiveBefore(validUntilMs)
        if (renewByMs !== null && startMs > renewByMs) throw new Error('Опоздание продления эффекта')

        const expiresMs = Math.min(startMs + durationMs, validUntilMs)
        this.wheel.start(startMs, expiresMs - startMs)
        this.record(startMs, operation(this.block, start))
        return { startMs, expiresMs }
    }

    release() {
        if (blocks.get(this.block) !== this) return

        const now = nowMs()
        this.wheel.stop(now)
        this.record(now, operation(this.block, stop))
        this.record(now, output(11, this.block))
        blocks.delete(this.block)
    }

    state(atMs: number) {
        return this.wheel.snapshot(atMs)
    }

    snapshot() {
        return [...this.setup, ...this.operations].map(report => ({ ...report, data: Array.from(report.data) }))
    }
}
