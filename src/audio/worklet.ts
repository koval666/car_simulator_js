import { CarProcessor } from './processor'
import type { AudioMessage, AudioPacket, WorkletOptions, WorkletView } from './protocol'

declare const currentFrame: number
declare class AudioWorkletProcessor {
    readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof CarWorklet): void

class CarWorklet extends AudioWorkletProcessor {
    private readonly processor: CarProcessor
    private warmup?: (length: number) => boolean
    private source?: MessagePort
    private view?: WorkletView

    constructor({ processorOptions }: { processorOptions: WorkletOptions }) {
        super()
        this.processor = new CarProcessor(processorOptions.profile)
        this.warmup = this.processor.createWarmup(processorOptions.warmup)
        this.port.onmessage = ({ data }) => this.receive(data)
        this.port.onmessageerror = () => this.port.postMessage(null)
    }

    private receive(message: AudioMessage | WorkletView) {
        if (message.kind === 'view') {
            this.view = message
            const { source, generation } = message
            if (!source) return

            this.warmup = undefined
            this.source = source
            source.onmessage = ({ data }: MessageEvent<AudioPacket>) => {
                if (source !== this.source || !this.view) return
                const { inside, paths, travel } = this.view
                this.processor.receive({ kind: 'frames', generation, ...data, inside, paths, travel }, currentFrame)
            }
            return
        }

        if (message.kind === 'pause' || message.kind === 'reset') {
            this.source?.close()
            this.source = undefined
            this.view = undefined
        }
        this.processor.receive(message, currentFrame)
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
        const [left, right] = outputs[0]
        if (this.warmup && !this.warmup(left.length)) this.warmup = undefined
        const report = this.processor.process(currentFrame, left, right)
        if (report) this.port.postMessage(report)
        return true
    }
}

registerProcessor('car', CarWorklet)
