import SimulationWorker from '../simulation/simulation-worker?worker'
import type { FromSimulation, Request, ToSimulation } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'

export class SimulationClient {
    private worker?: Worker
    private seq = 0
    private received = 0
    private stateRequest = 0

    start(receive: (message: FromSimulation) => void, fail: () => void) {
        const worker = this.worker = new SimulationWorker()
        worker.onerror = fail
        worker.onmessageerror = fail
        worker.onmessage = ({ data }: MessageEvent<FromSimulation>) => {
            if (data.seq <= this.received) return
            this.received = data.seq
            if (data.type === 'state' && data.request < this.stateRequest) return
            receive(data)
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

    stop() {
        this.worker?.terminate()
        this.worker = undefined
    }
}
