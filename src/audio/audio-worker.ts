import { stepsPerSecond } from '../simulation/clock'
import { CarProcessor } from './processor'
import type { AudioMessage } from './sound'
import { sampleRate } from './synthesis'

export type AudioBlock = {
    generation: number
    steps: number
    sampleRate: number
    left: Float32Array<ArrayBuffer>
    right: Float32Array<ArrayBuffer>
}

const processor = new CarProcessor()
let currentFrame = 0
self.postMessage(processor.diagnostics)

self.onmessage = ({ data }: MessageEvent<AudioMessage>) => {
    processor.receive(data, currentFrame)
    if (data.kind === 'settings') return
    if (data.kind !== 'frames') {
        // Запланированные блоки гасит GainNode. Хвост процессора не должен звучать после возврата с паузы.
        processor.silence()
        return
    }

    const end = data.first + data.frames.length
    const length = Math.round(end * sampleRate / stepsPerSecond) - Math.round(data.first * sampleRate / stepsPerSecond)
    const left = new Float32Array(length)
    const right = new Float32Array(length)
    const report = processor.process(currentFrame, left, right)
    currentFrame += length

    const block: AudioBlock = { generation: data.generation, steps: data.frames.length, sampleRate, left, right }
    self.postMessage(block, { transfer: [left.buffer, right.buffer] })
    if (report) self.postMessage(report)
}
