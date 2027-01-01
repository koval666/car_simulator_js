import type { Dynamics } from '../physics/dynamics'
import { stepsPerSecond } from '../simulation/clock'
import type { PairMessage } from '../simulation/simulationProtocol'
import { DriveSampler, OpponentView } from './drivePose'
import { grGap, grPose } from './grContact'
import { DriveContacts, freshMs, sample, state } from './grDriveContact'
import { nextClockOffsetMs, predictPose, type DriveSample } from './grPrediction'
import { bodyCenter, PairContact } from './grSpatial'
import type { DriveEvent, DriveSnapshot, OpponentPose } from './types'
import { forwardSpeed } from './wheelMotion'

const ready = 1
const receiving = 2
const admitted = 4
const recoveryMs = 100
const idleMs = 60_000

export class LivePair {
    private readonly contacts: DriveContacts
    private readonly history: DriveSample[] = []
    private latest?: DriveSnapshot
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
    private readonly sampler = new DriveSampler()
    private readonly view = new OpponentView()

    constructor(private readonly host: boolean,
        private car: Dynamics,
        public generation: number,
        private readonly emit: (output: PairMessage) => void,
        private readonly hz: 30 | 60 = 60,
        private readonly flat = false,
        log: (message: string) => void = () => {}) {

        this.contacts = new DriveContacts(host, event => this.send(event), log)
    }

    private send(event: DriveEvent) {
        if (this.connected) this.emit({ type: 'pairEvent', event })
    }

    link(connected: boolean, offsetMs: number) {
        if (this.connected !== connected) {
            this.connected = connected
            this.offset = offsetMs
            this.forgetPeer()
            this.send({ type: this.stopped ? 'stop' : 'spawn', generation: this.generation })
        }
        this.targetOffset = offsetMs
    }

    stop() {
        if (this.stopped) return
        this.stopped = true
        this.disable()
        this.send({ type: 'stop', generation: this.generation })
    }

    suspendContacts() {
        this.movedAt = -Infinity
        this.disable()
    }

    resume() {
        if (!this.stopped) return
        this.stopped = false
        this.reset(this.car)
    }

    reset(car: Dynamics) {
        this.car = car
        this.generation++
        this.sequence = 0
        this.movedAt = -Infinity
        this.forgetPeer()
        this.send({ type: this.stopped ? 'stop' : 'spawn', generation: this.generation })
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
        this.view.reset()
    }

    receive(snapshot: DriveSnapshot) {
        if (!this.connected) return
        if (snapshot.generation <= this.stoppedGeneration || snapshot.generation < this.peerGeneration) return
        if (snapshot.generation > this.peerGeneration) {
            this.peerGeneration = snapshot.generation
            this.forgetPeer()
        }

        const latest = this.latest
        if (latest && (snapshot.vehicleId !== latest.vehicleId
            || snapshot.sequence <= latest.sequence || snapshot.step <= latest.step
            || snapshot.time <= latest.time)) return
        if (latest && snapshot.time - latest.time > freshMs) this.forgetPeer()

        this.latest = snapshot
        this.contacts.acknowledge(snapshot)
        this.history.push(sample(snapshot))
        if (this.history.length > 20) this.history.shift()
    }

    receiveEvent(event: DriveEvent) {
        if (!this.connected) return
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

        const car = this.car
        if (event.type === 'claim') this.contacts.receiveClaim(event, car, this.roomMs, this.history)
        else this.contacts.receiveDecision(event, car, this.roomMs)
    }

    private own(brake: number) {
        return this.sampler.capture(this.car, this.roomMs, brake, this.flat)
    }

    step(step: number, dueMs: number, brake: number, driving = true) {
        if (!this.connected || this.stopped) return
        this.offset = nextClockOffsetMs(this.offset, this.targetOffset)
        this.roomMs = dueMs + this.offset
        const own = this.own(brake)
        if (!driving) this.freshSince = Infinity
        else if (own.speed > .25) this.movedAt = own.ms
        const prediction = predictPose(this.history, own.ms)
        if (this.latest && prediction) this.observe(own, prediction.pose, prediction.reliable, this.latest)
        if (step * this.hz % stepsPerSecond >= this.hz) return

        this.contacts.flush()
        const snapshot = {
            ...state(this.contacts.snapshot(this.own(brake))), sequence: ++this.sequence,
            generation: this.generation, peerGeneration: this.peerGeneration,
            step, flags: this.flags, decision: this.contacts.decision,
            steer: own.steering, brake: brake > 0,
        }
        this.emit({ type: 'pairSnapshot', snapshot })
    }

    private observe(own: DriveSample, predicted: DriveSample, reliable: boolean, latest: DriveSnapshot) {
        if (!reliable || this.contacts.expired(own.ms)) this.freshSince = Infinity
        else this.freshSince = Math.min(own.ms, this.freshSince)
        const fresh = own.ms - this.freshSince >= recoveryMs
        const moving = own.ms - this.movedAt < idleMs
        const pairReady = fresh && moving && latest.peerGeneration === this.generation
            && (latest.flags & (ready | receiving)) === (ready | receiving)
        const granted = !!(latest.flags & admitted)
        const permit = pairReady && (this.host || granted)
            && (this.active || new PairContact(own, predicted).gap > .1)
        const active = permit && granted
        if (!active && this.active) this.contacts.reset()
        this.active = active
        this.flags = (moving ? ready : 0) | (fresh ? receiving : 0) | (permit ? admitted : 0)

        const other = this.contacts.project(predicted)
        if (active) this.contacts.step(own, other, this.car, this.generation, latest)
        this.view.update(own, other, reliable, active)
    }

    display() {
        const ageMs = this.latest ? Math.max(0, this.roomMs - this.latest.time) : null
        const opacity = Math.min(1, Math.max(0, (2000 - (ageMs ?? 0)) / 1000))
        const ghost = !this.active
        const pose = this.view.visible(this.active, this.history.at(-1), this.car.barriers)
        let remote: OpponentPose | null = null
        let gap: number | null = null
        if (pose && opacity > 0) {
            const { x, z } = this.flat ? pose : bodyCenter(pose)
            const { y, pitch, roll } = pose.elevation
            remote = {
                vehicleId: pose.vehicle.id, x, y, z, pitch, roll, yaw: pose.yaw, speed: forwardSpeed(pose),
                steer: pose.steering, brake: !!pose.brake,
                ghost, generation: this.peerGeneration, alpha: (ghost ? .46 : 1) * opacity,
            }
            gap = this.flat ? grGap(grPose(this.car), pose) : new PairContact(this.own(0), pose).gap
        }
        return { remote, ghost, contacts: this.contacts.contacts, gap, ageMs }
    }
}
