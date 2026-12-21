import SimulationWorker from '../simulation/simulation-worker?worker'
import type { FromSimulation, Request, ToSimulation } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'
import { PairSession } from '../multiplayer/session'
import type { PairOptions } from '../multiplayer/types'

export class SimulationClient {
    private worker?: Worker
    private seq = 0
    private received = 0
    private stateRequest = 0
    private generation = 0
    private pair?: PairSession
    private preparation?: Promise<void>

    start(receive: (message: FromSimulation) => void, fail: () => void) {
        const worker = this.worker = new SimulationWorker()
        worker.onerror = fail
        worker.onmessageerror = fail
        worker.onmessage = ({ data }: MessageEvent<FromSimulation>) => {
            if (data.seq <= this.received) return
            this.received = data.seq
            if (data.type === 'state' && data.request < this.stateRequest) return
            if (data.type === 'pairSnapshot' || data.type === 'pairEvent') {
                if (data.generation === this.generation) this.pair?.send(data)
                return
            }
            if (data.type === 'ready') this.generation = data.generation
            receive(data)
            if (data.type === 'ready') this.pair?.attach()
        }
    }

    send(request: Request, generation: number) {
        if (!this.worker) return
        const message: ToSimulation = { ...request, generation, seq: ++this.seq, timeMs: nowMs() }
        if (request.type === 'pause' || request.type === 'resume' || request.type === 'singleStep') {
            this.stateRequest = message.seq
        }
        this.worker.postMessage(message)
    }

    get preparingPair() {
        return !!this.preparation
    }

    startPair(options: PairOptions, onStatus: (text: string) => void): Promise<void> {
        const current = this.pair?.options
        if (current?.room === options.room && current.role === options.role && current.track === options.track) {
            return this.preparation ?? Promise.resolve()
        }

        this.stopPair()
        const pair = new PairSession(options, message => this.send(message, this.generation))
        this.pair = pair
        this.preparation = pair.start(onStatus).finally(() => {
            if (this.pair === pair) this.preparation = undefined
        })
        return this.preparation
    }

    pairStats() {
        return this.pair?.stats()
    }

    stopPair() {
        this.pair?.close()
        this.pair = undefined
        this.preparation = undefined
    }

    stop() {
        this.stopPair()
        this.worker?.terminate()
        this.worker = undefined
    }
}
