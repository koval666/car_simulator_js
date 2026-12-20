import { facade } from '../world/parking/parking'
import type { Input, Mode, Request } from '../simulation/simulationProtocol'
import type { VehicleSetup } from '../vehicle/setup'
import type { prepareArea } from './trackLoader'
import type { SimulationClient } from './simulationClient'

export type Area = NonNullable<Awaited<ReturnType<typeof prepareArea>>>
type Pending = {
    generation: number
    area: Area
    mode: Mode
    resume: boolean
    committed: boolean
    fromMenu: boolean
}

export function freeDrive(value: Mode) {
    return value.kind === 'drive' || value.kind === 'replay'
}

export class Session {
    private nextGeneration = 0
    private cachedTrack?: { id: string, physicsVersion: string }
    paused = true
    finished = false
    failed = false
    starting = false
    preparing = false
    interrupted = false
    generation = 0
    mode: Mode = { kind: 'drive' }
    pending?: Pending

    constructor(private readonly client: SimulationClient, public area: Area) {}

    send(request: Request) {
        this.client.send(request, this.generation)
    }

    get track() {
        return freeDrive(this.mode) ? this.area.track : undefined
    }

    get parking() {
        return !this.track && this.mode.kind !== 'maneuver'
    }

    get reflector() {
        return this.parking ? facade : this.track?.view.walls
    }

    get canLaunch() {
        return !this.pending && !this.preparing && !this.failed && !this.starting
    }

    get canResume() {
        return !this.pending && !!this.generation && this.paused && !this.finished && !this.failed
    }

    pause() {
        this.starting = false
        if (this.pending) this.pending.resume = false
        this.paused = true
        if (this.generation) this.send({ type: 'pause' })
    }

    resume(data: Input) {
        this.paused = false
        this.send({ type: 'resume', data })
    }

    finish() {
        this.finished = true
        this.paused = true
    }

    prepare(next: Mode,
        location: Area,
        vehicle: VehicleSetup,
        continueDriving: boolean,
        fromMenu: boolean) {

        this.starting = false
        this.pending = {
            generation: ++this.nextGeneration, area: location, mode: next,
            resume: continueDriving, committed: false, fromMenu
        }
        const track = freeDrive(next) ? location.track : undefined
        this.client.send({
            type: 'prepare', selection: { mode: next, setup: vehicle, track: track?.start },
            geometry: track && (this.cachedTrack?.id !== track.start.id || this.cachedTrack.physicsVersion !== track.start.physicsVersion)
                ? track.geometry : undefined
        }, this.pending.generation)
    }

    commit() {
        if (!this.pending || this.pending.committed) return
        this.pending.committed = true
        this.client.send({ type: 'commit' }, this.pending.generation)
    }

    accept(generation: number) {
        const next = this.pending
        if (!next?.committed || next.generation !== generation) return
        const oldView = this.area.track?.view
        this.paused = true
        this.finished = false
        this.generation = generation
        this.mode = next.mode
        this.area = next.area
        this.pending = undefined
        if (freeDrive(this.mode) && this.area.track) this.cachedTrack = this.area.track.start
        return { oldView, resume: next.resume, fromMenu: next.fromMenu }
    }

    cancel() {
        if (!this.pending || this.pending.committed) return false
        this.client.send({ type: 'cancel' }, this.pending.generation)
        const view = this.pending.area.track?.view
        if (view && view !== this.area.track?.view) view.dispose()
        this.pending = undefined
        return true
    }
}
