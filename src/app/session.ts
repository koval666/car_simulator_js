import { facade } from '../world/parking/parking'
import { supportsLapTiming } from '../world/tracks/course'
import type { Input, Mode, Request, RoomDrive } from '../simulation/simulationProtocol'
import type { VehicleSetup } from '../vehicle/setup'
import type { prepareArea } from './trackLoader'
import type { SimulationClient } from './simulationClient'
import type { RoomSession } from '../multiplayer/roomSession'

export type Area = NonNullable<Awaited<ReturnType<typeof prepareArea>>>
type Phase = 'idle' | 'starting' | 'running' | 'paused' | 'finished' | 'failed'
type Selection = { stage: 'selecting', interrupted: boolean }
type Pending = {
    stage: 'preparing' | 'committing'
    generation: number
    area: Area
    mode: Mode
    resume: boolean
    fromMenu: boolean
    room?: RoomSession
}

export function freeDrive(value: Mode) {
    return value.kind === 'drive' || value.kind === 'replay'
}

export class Session {
    private nextGeneration = 0
    private cachedTrack?: { id: string, physicsVersion: string }
    private phase: Phase = 'idle'
    private rate = 1
    private transition?: Selection | Pending
    generation = 0
    mode: Mode = { kind: 'drive' }

    get paused() { return this.phase !== 'running' }
    get multiplayer() { return this.mode.kind === 'drive' ? this.mode.multiplayer : undefined }
    get inRoom() {
        const multiplayer = this.multiplayer
        return !!multiplayer && 'limit' in multiplayer
    }
    get pairOpponentSlot() {
        const pair = this.multiplayer
        return pair && 'role' in pair && pair.role === 'host' ? 1 : 0
    }
    get playbackRate() { return this.rate }

    setPlaybackRate(rate: number) {
        if (this.mode.kind !== 'replay') return
        this.rate = rate
        this.send({ type: 'playbackRate', rate })
    }

    get finished() { return this.phase === 'finished' }
    get failed() { return this.phase === 'failed' }
    get starting() { return this.phase === 'starting' }
    get pending() { return this.transition?.stage === 'selecting' ? undefined : this.transition }

    constructor(private readonly client: SimulationClient, public area: Area) {}

    send(request: Request) {
        this.client.send(request, this.generation)
    }

    get track() {
        return freeDrive(this.mode) ? this.area.track : undefined
    }

    get timedTrack() {
        const track = this.track
        return track && supportsLapTiming(track.start.id) ? track : undefined
    }

    get parking() {
        return !this.track && this.mode.kind !== 'maneuver'
    }

    get reflector() {
        return this.parking ? facade : this.track?.view.walls
    }

    get canLaunch() {
        return !this.transition && !this.failed && !this.starting
    }

    get canResume() {
        return !this.transition && this.phase === 'paused'
    }

    attachRoom(multiplayer: RoomDrive) {
        this.mode = { kind: 'drive', multiplayer }
        this.send({ type: 'attachRoom', slot: multiplayer.slot, limit: multiplayer.limit })
    }

    beginSelection() {
        if (!this.canLaunch) return
        const selection: Selection = { stage: 'selecting', interrupted: false }
        this.transition = selection
        return selection
    }

    endSelection(selection: Selection) {
        if (this.transition === selection) this.transition = undefined
    }

    pause(menu: boolean) {
        if (this.transition?.stage === 'selecting') this.transition.interrupted = true
        else if (this.transition) this.transition.resume = false
        if (this.phase === 'running' || this.starting) this.phase = 'paused'
        if (this.generation && !this.failed) this.send({ type: 'pause', menu })
    }

    startAfterFrame() {
        if (this.canResume) this.phase = 'starting'
    }

    takeStart() {
        if (!this.starting) return false
        this.phase = 'paused'
        return true
    }

    resume(data: Input) {
        this.phase = 'running'
        this.send({ type: 'resume', data })
    }

    step(data: Input) {
        this.phase = 'paused'
        this.send({ type: 'singleStep', data })
    }

    receiveState(paused: boolean) {
        if (this.phase === 'running' || this.phase === 'paused') this.phase = paused ? 'paused' : 'running'
    }

    finish() {
        if (!this.failed) this.phase = 'finished'
    }

    stop() {
        this.send({ type: 'stop' })
        const oldView = this.area.track?.view
        this.area = { position: 'parking', track: undefined, quality: this.area.quality }
        this.cachedTrack = undefined
        this.generation = 0
        this.mode = { kind: 'drive' }
        this.phase = 'idle'
        return oldView
    }

    fail() {
        this.phase = 'failed'
        this.releasePending()
    }

    prepare(next: Mode,
        location: Area,
        vehicle: VehicleSetup,
        continueDriving: boolean,
        fromMenu: boolean,
        room?: RoomSession) {

        this.transition = {
            stage: 'preparing',
            generation: ++this.nextGeneration, area: location, mode: next,
            resume: continueDriving, fromMenu, room
        }
        const track = freeDrive(next) ? location.track : undefined
        this.client.send({
            type: 'prepare', selection: { mode: next, setup: vehicle, track: track?.start },
            geometry: track && (this.cachedTrack?.id !== track.start.id || this.cachedTrack.physicsVersion !== track.start.physicsVersion)
                ? track.geometry : undefined
        }, this.transition.generation)
    }

    commit() {
        if (this.transition?.stage !== 'preparing') return
        this.transition.stage = 'committing'
        this.client.send({ type: 'commit' }, this.transition.generation)
    }

    accept(generation: number) {
        const next = this.pending
        if (next?.stage !== 'committing' || next.generation !== generation) return
        const oldView = this.area.track?.view
        this.phase = next.resume ? 'starting' : 'paused'
        this.generation = generation
        this.mode = next.mode
        if (next.mode.kind !== 'replay') this.rate = 1
        else if (this.rate !== 1) this.send({ type: 'playbackRate', rate: this.rate })
        this.area = next.area
        this.transition = undefined
        if (freeDrive(this.mode) && this.area.track) this.cachedTrack = this.area.track.start
        return { oldView, fromMenu: next.fromMenu, room: next.room }
    }

    cancel() {
        if (this.transition?.stage !== 'preparing') return false
        this.client.send({ type: 'cancel' }, this.transition.generation)
        this.releasePending()
        return true
    }

    private releasePending() {
        const pending = this.pending
        void pending?.room?.close()
        const view = pending?.area.track?.view
        if (view && view !== this.area.track?.view) view.dispose()
        this.transition = undefined
    }
}
