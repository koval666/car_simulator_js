import type { VehicleProfile } from '../vehicle/profile'
import { selectedVehicle } from '../vehicle/catalog'
import SimulationWorker from '../simulation/simulation-worker?worker'
import { unpackAudioFrames } from '../audio/protocol'
import type { FromSimulation, PackedDisplay, Request, ToSimulation } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'
import { PairSession } from '../multiplayer/session'
import { GroupSession } from '../multiplayer/groupSession'
import { isPaintId, validNickname, type DriverProfile } from '../profile'
import type { GroupOptions, GroupSlot, GroupStats } from '../multiplayer/groupTypes'
import type { PairOptions, PairStats } from '../multiplayer/types'
import type { RoomSession } from '../multiplayer/roomSession'

type PreparedVehicle = {
    assertReady(): void
    activate(): void
    dispose(): void
}

export class SimulationClient {
    private receive!: (message: FromSimulation) => void
    private fail!: () => void
    private cancelVehicle?: () => void
    private worker?: Worker
    private seq = 0
    private received = 0
    private stateRequest = 0
    private generation = 0
    private pausedHostGeneration?: number
    private network?: PairSession | GroupSession | RoomSession
    private preparation?: Promise<void>
    private driverProfile?: DriverProfile

    start(receive: (message: FromSimulation) => void, fail: () => void) {
        this.receive = receive
        this.fail = fail
        this.bindWorker(new SimulationWorker({ name: selectedVehicle.id }))
    }

    async prepareVehicle(profile: VehicleProfile, signal: AbortSignal) {
        signal.throwIfAborted()
        this.cancelVehicle?.()
        const worker = new SimulationWorker({ name: profile.id })
        return new Promise<PreparedVehicle>((resolve, reject) => {
            const release = () => {
                this.cancelVehicle = undefined
                signal.removeEventListener('abort', cancel)
                worker.onmessage = null
                worker.onerror = worker.onmessageerror = null
            }
            const cancel = () => {
                if (this.cancelVehicle !== cancel) return
                release()
                worker.terminate()
                reject(signal.reason ?? new Error('Не удалось запустить симуляцию'))
            }
            const assertReady = () => {
                signal.throwIfAborted()
                if (this.cancelVehicle !== cancel) throw new Error('Симуляция недоступна')
            }

            this.cancelVehicle = cancel
            signal.addEventListener('abort', cancel)
            worker.onerror = worker.onmessageerror = cancel
            worker.onmessage = ({ data }: MessageEvent<FromSimulation<PackedDisplay>>) => {
                if (data.type !== 'maneuvers' || data.vehicleId !== profile.id) return cancel()
                const activate = () => {
                    assertReady()
                    release()
                    this.bindWorker(worker)
                    this.received = data.seq
                    this.receive(data)
                }
                resolve({ assertReady, activate, dispose: cancel })
            }
        })
    }

    private bindWorker(worker: Worker) {
        this.worker?.terminate()
        this.worker = worker
        this.generation = 0
        this.pausedHostGeneration = undefined
        this.seq = this.received = this.stateRequest = 0
        worker.onerror = worker.onmessageerror = () => {
            if (worker === this.worker) this.fail()
        }
        worker.onmessage = ({ data }: MessageEvent<FromSimulation<PackedDisplay>>) => {
            if (worker !== this.worker || data.seq <= this.received) return
            this.received = data.seq
            if (data.type === 'state' && data.request < this.stateRequest) return
            if (data.type === 'snapshots') {
                const signals = unpackAudioFrames(data.data.signals)
                this.receive({ ...data, data: { ...data.data, signals } })
                return
            }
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
            if ((data.type === 'ready' || data.type === 'state')
                && data.generation === this.generation && previous && 'room' in previous) {
                this.updateRoomPerformance(previous, data)
            }
            this.receive(data)
            if (data.type === 'ready' && this.network === previous) {
                previous?.attach()
                this.timing?.begin(this.generation)
            }
        }
    }

    private updateRoomPerformance(session: RoomSession,
        message: Extract<FromSimulation, { type: 'ready' | 'state' }>) {

        const host = session.options.slot === session.room.host
        if (message.type === 'state' && message.interruption?.cause === 'lag') {
            this.pausedHostGeneration = host && message.paused ? session.room.generation : undefined
            return
        }

        const resumedAfterLag = message.type === 'state' && !message.paused && host
            && this.pausedHostGeneration === session.room.generation
        this.pausedHostGeneration = undefined
        if (!resumedAfterLag) session.clearCurrentPerformance()
    }

    send(request: Request, generation: number) {
        if (!this.worker) return
        const message: ToSimulation = { ...request, generation, seq: ++this.seq, timeMs: nowMs() }
        if (request.type === 'pause' || request.type === 'resume' || request.type === 'singleStep') {
            this.stateRequest = message.seq
        }
        if (request.type === 'audio' && request.port) this.worker.postMessage(message, [request.port])
        else this.worker.postMessage(message)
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
        this.pausedHostGeneration = undefined
        this.preparation = undefined
        return network?.close()
    }

    stop() {
        this.cancelVehicle?.()
        void this.stopNetwork()
        this.worker?.terminate()
        this.worker = undefined
    }
}
