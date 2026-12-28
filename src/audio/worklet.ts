import type { SoundProfile } from '../vehicle/profile'
import { CarProcessor } from './processor'

declare const currentFrame: number
declare class AudioWorkletProcessor {
    readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof CarWorklet): void

class CarWorklet extends AudioWorkletProcessor {
    private readonly processor: CarProcessor

    constructor({ processorOptions }: { processorOptions: SoundProfile }) {
        super()
        this.processor = new CarProcessor(processorOptions)
        this.port.onmessage = ({ data }) => this.processor.receive(data, currentFrame)
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
        const [left, right] = outputs[0]
        const report = this.processor.process(currentFrame, left, right)
        if (report) this.port.postMessage(report)
        return true
    }
}

registerProcessor('car', CarWorklet)
