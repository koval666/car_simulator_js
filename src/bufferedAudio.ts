import { stepsPerSecond } from './clock'
import AudioWorker from './audio-worker?worker'
import type { AudioBlock } from './audio-worker'
import type { AudioMessage, Diagnostics } from './sound'

export class BufferedAudio {
    private readonly worker = new AudioWorker()
    private readonly sources = new Set<AudioBufferSourceNode>()
    private output?: GainNode
    private nextStart = 0
    private generation = 0
    private underruns = 0
    private pendingSteps = 0
    private skipped = 0

    constructor(private readonly context: AudioContext,
        report: (data: Diagnostics) => void,
        fail: (error: ErrorEvent) => void) {

        this.worker.onerror = fail
        this.worker.onmessage = ({ data }: MessageEvent<AudioBlock | Diagnostics>) => {
            if ('peak' in data) {
                data.underruns += this.underruns
                data.skipped += this.skipped
                data.bufferedMs += Math.max(0, this.nextStart - context.currentTime) * 1000
                report(data)
            } else if (data.generation === this.generation) {
                this.pendingSteps -= data.steps
                if (context.state === 'running') this.schedule(data)
            }
        }
    }

    send(message: AudioMessage) {
        if (message.kind === 'frames') {
            const buffered = Math.max(0, this.nextStart - this.context.currentTime)
            if (buffered + this.pendingSteps / stepsPerSecond > .18) {
                this.skipped += message.frames.length
                this.worker.postMessage({ kind: 'pause', generation: this.generation })
                return
            }
            this.pendingSteps += message.frames.length
        } else if (message.kind === 'pause' || message.kind === 'reset') {
            this.pendingSteps = 0
            this.generation = message.generation
            this.stop()
        }
        this.worker.postMessage(message)
    }

    close() {
        this.stop()
        this.worker.terminate()
    }

    private stop() {
        if (!this.output) return
        const end = this.context.currentTime + .008
        this.output.gain.setValueAtTime(1, this.context.currentTime)
        this.output.gain.linearRampToValueAtTime(0, end)
        for (const source of this.sources) source.stop(end)
        this.sources.clear()
        this.output = undefined
        this.nextStart = 0
    }

    private schedule(block: AudioBlock) {
        const context = this.context
        const now = context.currentTime
        if (!this.output) {
            this.output = context.createGain()
            this.output.connect(context.destination)
        }
        if (this.nextStart <= now) {
            if (this.nextStart) this.underruns++
            this.nextStart = now + .035
        }

        const buffer = context.createBuffer(2, block.left.length, block.sampleRate)
        buffer.copyToChannel(block.left, 0)
        buffer.copyToChannel(block.right, 1)
        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(this.output)
        this.sources.add(source)
        source.onended = () => this.sources.delete(source)
        source.start(this.nextStart)
        this.nextStart += buffer.duration
    }
}
