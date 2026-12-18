type Report = {
    kind: 'Feature' | 'Output'
    id: number
    data: Uint8Array
}

const blockCount = 40
const constantForce = 1
const start = 1
const stop = 3
const durationMs = 20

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
    if (status === 2) throw new Error('Нет свободного блока эффекта')
    if (status !== 1 || block < 1 || block > blockCount) throw new Error('Блок эффекта не выделен')
    return block
}

function definition(block: number) {
    const report = output(1, block)
    report.data[1] = constantForce
    new DataView(report.data.buffer).setUint16(2, durationMs, true)
    report.data[8] = 255
    report.data[9] = 1
    report.data[10] = 1
    return report
}

function magnitude(block: number, value: number) {
    if (!Number.isInteger(value) || Math.abs(value) > 10000) throw new RangeError('Команда за пределами HID')

    const report = output(5, block)
    new DataView(report.data.buffer).setInt16(1, value, true)
    return report
}

function operation(block: number, action: typeof start | typeof stop) {
    const report = output(10, block)
    report.data[1] = action
    report.data[2] = action === start ? 1 : 0
    return report
}

const blocks = new Map<number, MemoryEffect>()

function blockLoad() {
    for (let id = 1; id <= blockCount; id++) {
        if (!blocks.has(id)) return feature(6, id, 1)
    }
    return feature(6, 0, 2)
}

export class MemoryEffect {
    private readonly block: number
    private readonly reports: Report[] = []

    constructor() {
        const create = feature(5, constantForce)
        const reply = blockLoad()
        this.block = allocatedBlock(reply)
        blocks.set(this.block, this)
        this.reports.push(create, reply, definition(this.block))
    }

    async play(value: number) {
        if (blocks.get(this.block) !== this) throw new Error('Эффект освобождён')
        const command = magnitude(this.block, value)
        this.reports.splice(3, 2, command, operation(this.block, start))
        await new Promise<void>(resolve => setTimeout(resolve, 0))
    }

    release() {
        if (blocks.get(this.block) !== this) return

        this.reports.push(operation(this.block, stop), output(11, this.block))
        blocks.delete(this.block)
    }

    snapshot() {
        return this.reports.map(({ kind, id, data }) => ({ kind, id, data: Array.from(data) }))
    }
}
