import { CarProcessor } from './processor'

declare const currentFrame: number
declare class AudioWorkletProcessor {
    readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

class CarWorklet extends AudioWorkletProcessor {
    private readonly processor = new CarProcessor()

    constructor() {
        super()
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
