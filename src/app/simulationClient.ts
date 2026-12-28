import { selectedVehicle } from '../vehicle/catalog'
import SimulationWorker from '../simulation/simulation-worker?worker'
import type { FromSimulation, Request, ToSimulation } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'
import { PairSession } from '../multiplayer/session'
import { GroupSession } from '../multiplayer/groupSession'
import { isPaintId, validNickname, type DriverProfile } from '../profile'
import type { GroupOptions, GroupSlot, GroupStats } from '../multiplayer/groupTypes'
import type { PairOptions, PairStats } from '../multiplayer/types'
import type { RoomSession } from '../multiplayer/roomSession'

export class SimulationClient {
    private worker?: Worker
    private seq = 0
    private received = 0
    private stateRequest = 0
    private generation = 0
    private network?: PairSession | GroupSession | RoomSession
    private preparation?: Promise<void>
    private driverProfile?: DriverProfile

    start(receive: (message: FromSimulation) => void, fail: () => void) {
        const worker = this.worker = new SimulationWorker({ name: selectedVehicle.id })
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
                if (data.generation === this.generation && this.network && !(this.network instanceof PairSession)) {
                    this.network.send(data)
                }
                return
            }
            if (data.type === 'adjustBots' || data.type === 'roomPerformance' || data.type === 'hostReleased') {
                if (data.generation === this.generation && this.network && 'room' in this.network) {
                    if (data.type === 'adjustBots') this.network.adjustBots(data.delta)
                    else if (data.type === 'roomPerformance') this.network.reportPerformance(data.sample)
                    else this.network.send(data)
                }
                return
            }
            if (data.type === 'trackDay') {
                if (data.generation === this.generation) this.timing?.record(data.generation, data.event)
                return
            }
            const previous = this.network
            if (data.type === 'ready') this.generation = data.generation
            if ((data.type === 'ready' || data.type === 'state' && data.interruption?.cause !== 'lag')
                && data.generation === this.generation && previous && 'room' in previous) {
                previous.clearCurrentPerformance()
            }
            receive(data)
            if (data.type === 'ready' && this.network === previous) {
                previous?.attach()
                this.timing?.begin(this.generation)
            }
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
        void this.stopNetwork()
        const receive = (message: Request) => {
            if (this.network === network) this.send(message, this.generation)
        }
        const network = 'slot' in options ? new GroupSession(options, receive) : new PairSession(options, receive)
        this.network = network
        this.preparation = network.start(message => {
            if (this.network === network) onStatus(message)
        }).then(() => {
            if (this.network === network && this.driverProfile) network.setDriverProfile(this.driverProfile)
        }).finally(() => {
            if (this.network === network) this.preparation = undefined
        })
    }

    bindRoom(room: RoomSession, onStatus: (text: string) => void) {
        void this.stopNetwork()
        this.network = room
        if (this.driverProfile) room.setDriverProfile(this.driverProfile)
        room.bind(message => {
            if (this.network === room) this.send(message, this.generation)
        }, message => {
            if (this.network === room) onStatus(message)
        })
        room.trackDay.begin(this.generation)
    }

    private get timing() {
        return this.network && 'trackDay' in this.network ? this.network.trackDay : undefined
    }

    trackDay() {
        return this.timing?.view()
    }

    get room() {
        return this.network && 'room' in this.network ? this.network.room : undefined
    }

    setDriverProfile({ nickname, color }: DriverProfile) {
        if (!validNickname(nickname) || !isPaintId(color)) return
        if (this.driverProfile?.nickname === nickname && this.driverProfile.color === color) return

        this.driverProfile = { nickname, color }
        this.network?.setDriverProfile(this.driverProfile)
    }

    opponentProfile(slot: GroupSlot) {
        return this.network?.opponentProfile(slot)
    }

    networkStats(): PairStats | GroupStats | undefined {
        return this.network?.stats()
    }

    stopNetwork() {
        const network = this.network
        this.network = undefined
        this.preparation = undefined
        return network?.close()
    }

    stop() {
        void this.stopNetwork()
        this.worker?.terminate()
        this.worker = undefined
    }
}
