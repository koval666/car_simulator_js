import { SteeringAssist } from '../../src/assists/steeringAssist'
import { dt, SimulationClock, stepsPerSecond } from '../../src/simulation/clock'
import { DriverAssists } from '../../src/simulation/driver'
import { grGap, predictPose, type GrSample } from './grDetect'
import { DriveContacts, freshMs, sample, state } from './grDriveContact'
import type { DriveCommand, DriveEvent, DriveInput, DriveOutput, DriveSnapshot } from './grDriveTypes'
import { sampleGrDriver, startGrDriver } from './grRun'
import { GrSmoothing } from './grSmoothing'

const ready = 1
const receiving = 2
const admitted = 4
const recoveryMs = 100
const idleMs = 60_000
const lagLimitMs = 250

function approach(current: number, target: number, step: number) {
    return current + Math.max(-step, Math.min(step, target - current))
}

function driver(host: boolean) {
    return {
        ...startGrDriver({ x: 0, z: host ? 0 : 12, speed: 0 }),
        steering: new SteeringAssist(), assists: new DriverAssists(),
    }
}

function advance(entry: ReturnType<typeof driver>, input: DriveInput) {
    const { command, car, assists, steering } = entry
    const turn = approach(command.steering, -input.steer, dt * (input.steer ? 1.6 : 3.2))
    if (car.drive.stalled && input.throttle > 0) assists.requestEngineStart()
    entry.command = assists.command(dt, {
        steering: steering.limit(turn, car, dt, 0),
        throttle: approach(command.throttle, input.throttle, dt * (input.throttle ? 2 : 5)),
        brake: input.brake, handbrake: 0, clutch: 0,
    }, car)
    car.step(dt, entry.command)
}

function visible(pose: GrSample, ghost: boolean, opacity = 1) {
    const { x, z, yaw } = pose
    return { x, z, yaw, ghost, alpha: (ghost ? .46 : 1) * opacity }
}

export class GrDrive {
    private readonly clock = new SimulationClock()
    private readonly history: GrSample[] = []
    private readonly contacts: DriveContacts
    private entry: ReturnType<typeof driver>
    private smoothing = new GrSmoothing()
    private input?: DriveInput
    private latest?: DriveSnapshot
    private generation = 1
    private peerGeneration = 0
    private stoppedGeneration = 0
    private sequence = 0
    private flags = 0
    private active = false
    private stopped = false
    private connected = false
    private offset = 0
    private targetOffset = 0
    private movedAt = -Infinity
    private freshSince = Infinity
    private roomMs = 0
    private lag = 0
    private remote?: GrSample

    constructor(private readonly host: boolean,
        private readonly hz: 30 | 60,
        private readonly emit: (output: DriveOutput) => void) {

        this.entry = driver(host)
        this.contacts = new DriveContacts(host, event => this.send(event), text => emit({ type: 'log', text }))
    }

    private send(event: DriveEvent) {
        if (this.connected) this.emit({ type: 'event', event })
    }

    command(message: DriveCommand, now: number) {
        switch (message.type) {
            case 'input':
                if (this.input && message.time < this.input.time) return
                this.input = message
                if (!message.active) this.stop()
                else if (!this.stopped && this.clock.paused) this.clock.resume(now)
                break
            case 'link':
                if (this.connected !== message.connected) {
                    this.connected = message.connected
                    this.offset = message.offsetMs
                    this.forgetPeer()
                    this.send({ type: this.stopped ? 'stop' : 'spawn', generation: this.generation })
                }
                this.targetOffset = message.offsetMs
                break
            case 'reset':
                this.entry = driver(this.host)
                this.movedAt = -Infinity
                this.spawn(now)
                break
            case 'resume':
                if (this.stopped && this.input?.active && now - this.input.time <= lagLimitMs) {
                    this.stopped = false
                    this.spawn(now)
                }
                break
            case 'snapshot':
                if (this.connected) this.receive(message.snapshot)
                break
            case 'event':
                if (this.connected) this.receiveEvent(message.event)
        }
    }

    private stop() {
        if (this.stopped) return
        this.stopped = true
        this.clock.paused = true
        this.disable()
        this.send({ type: 'stop', generation: this.generation })
        this.emit({ type: 'log', text: 'Расчёт остановлен. Для возврата продолжите заезд.' })
        this.frame()
    }

    private spawn(now: number) {
        this.disable()
        this.generation++
        this.sequence = 0
        this.lag = 0
        this.clock.steps = 0
        if (!this.stopped && this.input?.active) this.clock.resume(now)
        this.send({ type: this.stopped ? 'stop' : 'spawn', generation: this.generation })
        this.frame()
    }

    private disable() {
        this.active = false
        this.flags = 0
        this.freshSince = Infinity
        this.contacts.reset()
    }

    private forgetPeer() {
        this.disable()
        this.history.length = 0
        this.latest = undefined
        this.remote = undefined
        this.smoothing = new GrSmoothing()
    }

    private receive(snapshot: DriveSnapshot) {
        if (snapshot.generation <= this.stoppedGeneration || snapshot.generation < this.peerGeneration) return
        if (snapshot.generation > this.peerGeneration) {
            this.peerGeneration = snapshot.generation
            this.forgetPeer()
        }

        const latest = this.latest
        if (latest && (snapshot.sequence <= latest.sequence || snapshot.step <= latest.step
            || snapshot.time <= latest.time)) return
        if (latest && snapshot.time - latest.time > freshMs) this.forgetPeer()

        this.latest = snapshot
        this.contacts.acknowledge(snapshot)
        this.history.push(sample(snapshot))
        if (this.history.length > 20) this.history.shift()
    }

    private receiveEvent(event: DriveEvent) {
        if (event.type === 'spawn' || event.type === 'stop') {
            if (event.generation < this.peerGeneration) return
            if (event.type === 'stop') this.stoppedGeneration = event.generation
            if (event.generation > this.peerGeneration || event.type === 'stop') {
                this.peerGeneration = event.generation
                this.forgetPeer()
            }
            return
        }
        if (!this.active) return
        const host = this.host ? this.generation : this.peerGeneration
        const guest = this.host ? this.peerGeneration : this.generation
        if (event.hostGeneration !== host || event.guestGeneration !== guest) return

        const car = this.entry.car
        if (event.type === 'claim') this.contacts.receiveClaim(event, car, this.roomMs, this.history)
        else this.contacts.receiveDecision(event, car, this.roomMs)
    }

    tick(now: number) {
        if (!this.input || this.clock.paused) return
        const clock = this.clock
        this.lag = clock.lag(now)
        if (this.lag > lagLimitMs || now - this.input.time > lagLimitMs) {
            this.stop()
            return
        }

        let frameDue = false
        const target = clock.steps + clock.pending(now)
        while (clock.steps < target) {
            clock.steps++
            this.offset = approach(this.offset, this.targetOffset, .02)
            this.roomMs = clock.deadline(clock.steps) + this.offset
            advance(this.entry, this.input)
            this.observe()
            if (clock.steps * this.hz % stepsPerSecond < this.hz && this.connected) this.publish()
            if (clock.steps * 60 % stepsPerSecond < 60) frameDue = true
        }
        if (frameDue) this.frame()
    }

    private own() {
        return { ms: this.roomMs, ...sampleGrDriver(this.entry) }
    }

    private observe() {
        const own = this.own()
        if (own.speed > .25) this.movedAt = own.ms
        const latest = this.latest
        const prediction = predictPose(this.history, own.ms)
        if (!latest || !prediction) return
        if (!prediction.reliable || this.contacts.expired(own.ms)) this.freshSince = Infinity
        else this.freshSince = Math.min(own.ms, this.freshSince)
        const fresh = own.ms - this.freshSince >= recoveryMs
        const moving = own.ms - this.movedAt < idleMs
        const pairReady = fresh && moving && latest.peerGeneration === this.generation
            && (latest.flags & (ready | receiving)) === (ready | receiving)
        const granted = !!(latest.flags & admitted)
        const free = this.active || grGap(own, prediction.pose) > .1
        const admit = pairReady && (this.host || granted) && free
        const active = admit && granted
        if (!active && this.active) this.contacts.reset()
        this.active = active
        this.flags = (moving ? ready : 0) | (fresh ? receiving : 0) | (admit ? admitted : 0)

        const other = this.contacts.project(prediction.pose)
        if (active) this.contacts.step(own, other, this.entry.car, this.generation, latest)
        const view = this.smoothing
        this.remote = { ...view.track({ ms: own.ms, cars: [own, other], contacts: [] }, 0, !prediction.reliable), ms: own.ms }
        view.view.frames.length = 0
        view.view.resetSteps.length = 0
    }

    private publish() {
        this.contacts.flush()
        const snapshot = {
            ...state(this.contacts.snapshot(this.own())), sequence: ++this.sequence,
            generation: this.generation, peerGeneration: this.peerGeneration,
            step: this.clock.steps, flags: this.flags, decision: this.contacts.decision,
        }
        this.emit({ type: 'snapshot', snapshot })
    }

    private frame() {
        const own = this.own()
        const age = this.latest ? Math.max(0, own.ms - this.latest.time) : -1
        const opacity = Math.min(1, Math.max(0, (2000 - age) / 1000))
        const { drive } = this.entry.car
        const remote = this.remote && opacity > 0 ? visible(this.remote, !this.active, opacity) : null
        this.emit({
            type: 'frame', local: visible(own, !this.active), remote,
            age, step: this.clock.steps, speed: own.speed * 3.6, gear: drive.gear,
            rpm: drive.omega * 30 / Math.PI, contacts: this.contacts.contacts,
            gap: remote ? grGap(own, remote) : -1, lag: this.lag, stopped: this.stopped,
        })
    }
}
