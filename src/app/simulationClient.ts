import SimulationWorker from '../simulation/simulation-worker?worker'
import type { FromSimulation, Request, ToSimulation } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'
import { PairSession } from '../multiplayer/session'
import { GroupSession } from '../multiplayer/groupSession'
import type { GroupOptions } from '../multiplayer/groupTypes'
import type { PairOptions } from '../multiplayer/types'

export class SimulationClient {
    private worker?: Worker
    private seq = 0
    private received = 0
    private stateRequest = 0
    private generation = 0
    private network?: PairSession | GroupSession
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
                if (data.generation === this.generation && this.network instanceof PairSession) this.network.send(data)
                return
            }
            if (data.type === 'groupSnapshot' || data.type === 'groupEvent') {
                if (data.generation === this.generation && this.network instanceof GroupSession) this.network.send(data)
                return
            }
            if (data.type === 'ready') this.generation = data.generation
            receive(data)
            if (data.type === 'ready') this.network?.attach()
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

    get preparingNetwork() {
        return !!this.preparation
    }

    startNetwork(options: PairOptions | GroupOptions, onStatus: (text: string) => void) {
        this.stopNetwork()
        const receive = (message: Request) => this.send(message, this.generation)
        const network = 'slot' in options ? new GroupSession(options, receive) : new PairSession(options, receive)
        this.network = network
        this.preparation = network.start(onStatus).finally(() => {
            if (this.network === network) this.preparation = undefined
        })
    }

    networkStats() {
        return this.network?.stats()
    }

    stopNetwork() {
        this.network?.close()
        this.network = undefined
        this.preparation = undefined
    }

    stop() {
        this.stopNetwork()
        this.worker?.terminate()
        this.worker = undefined
    }
}
