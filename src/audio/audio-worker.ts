import { stepsPerSecond } from '../simulation/clock'
import type { SoundProfile } from '../vehicle/profile'
import { CarProcessor } from './processor'
import type { AudioMessage, AudioBlock } from './protocol'
import { sampleRate } from './synthesis'

let processor: CarProcessor
let currentFrame = 0

self.onmessage = ({ data }: MessageEvent<SoundProfile>) => {
    processor = new CarProcessor(data)
    self.onmessage = receive
    self.postMessage(processor.diagnostics)
}

function receive({ data }: MessageEvent<AudioMessage>) {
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
