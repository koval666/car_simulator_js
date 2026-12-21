import { Euler, Vector3 } from 'three'
import type { Dynamics } from '../physics/dynamics'
import { stepsPerSecond } from '../simulation/clock'
import type { PairMessage } from '../simulation/simulationProtocol'
import { coupe } from '../vehicle/coupe'
import { grGap, grPose } from './grContact'
import { DriveContacts, freshMs, sample, state } from './grDriveContact'
import { predictPose, trackVisiblePose, type DriveSample } from './grPrediction'
import { bodyCenter, PairContact } from './grSpatial'
import type { DriveEvent, DriveSnapshot, OpponentPose } from './types'

const ready = 1
const receiving = 2
const admitted = 4
const recoveryMs = 100
const idleMs = 60_000
const zero = { x: 0, z: 0, yaw: 0 }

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
    private remote?: DriveSample
    private previous?: DriveSample
    private correction = zero
    private readonly angles = new Euler(0, 0, 0, 'YXZ')
    private readonly angular = new Vector3()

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
        this.remote = undefined
        this.previous = undefined
    }

    receive(snapshot: DriveSnapshot) {
        if (!this.connected) return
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

    private own(brake: number): DriveSample {
        const { car, angles, angular } = this
        if (!this.flat) angles.setFromQuaternion(car.orientation)
        return {
            ms: this.roomMs, ...grPose(car),
            vx: car.linear.x, vz: car.linear.z,
            speed: Math.hypot(car.linear.x, car.linear.z),
            yawRate: angular.copy(car.angular).applyQuaternion(car.orientation).y,
            elevation: {
                y: this.flat ? 0 : car.center.y, vy: this.flat ? 0 : car.linear.y,
                pitch: angles.x, roll: angles.z,
            },
            steering: (car.wheels[0].steer + car.wheels[1].steer) / 2, brake, torqueNm: 0,
        }
    }

    step(step: number, dueMs: number, brake: number) {
        if (!this.connected || this.stopped) return
        this.offset += Math.max(-.02, Math.min(.02, this.targetOffset - this.offset))
        this.roomMs = dueMs + this.offset
        const own = this.own(brake)
        if (own.speed > .25) this.movedAt = own.ms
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
        this.remote = this.visible(own, other, reliable)
    }

    private visible(own: DriveSample, raw: DriveSample, reliable: boolean) {
        const expected = reliable && this.previous && predictPose([this.previous], own.ms)?.pose
        this.previous = reliable ? { ...raw, ms: own.ms } : undefined
        const previous = this.correction
        this.correction = zero
        if (!expected) return raw
        const dx = expected.x - raw.x
        const dz = expected.z - raw.z
        const angle = expected.yaw - raw.yaw
        const yaw = Math.atan2(Math.sin(angle), Math.cos(angle))
        if (Math.hypot(dx, dz) > coupe.width / 2 || Math.abs(yaw) > Math.PI / 4) return raw
        const change = { x: previous.x + dx, z: previous.z + dz, yaw: previous.yaw + yaw }
        const vertical = Math.abs(own.elevation.y - raw.elevation.y) - coupe.height
        this.correction = trackVisiblePose(own, raw, change, vertical)
        return {
            ...raw, x: raw.x + this.correction.x, z: raw.z + this.correction.z,
            yaw: raw.yaw + this.correction.yaw,
        }
    }

    display() {
        const ageMs = this.latest ? Math.max(0, this.roomMs - this.latest.time) : null
        const opacity = Math.min(1, Math.max(0, (2000 - (ageMs ?? 0)) / 1000))
        const ghost = !this.active
        const pose = this.remote
        let remote: OpponentPose | null = null
        let gap: number | null = null
        if (pose && opacity > 0) {
            const { x, z } = this.flat ? pose : bodyCenter(pose)
            const { y, pitch, roll } = pose.elevation
            remote = {
                x, y, z, pitch, roll, yaw: pose.yaw, speed: pose.speed,
                steer: pose.steering, brake: !!pose.brake,
                ghost, generation: this.peerGeneration, alpha: (ghost ? .46 : 1) * opacity,
            }
            gap = this.flat ? grGap(grPose(this.car), pose) : new PairContact(this.own(0), pose).gap
        }
        return { remote, ghost, contacts: this.contacts.contacts, gap, ageMs }
    }
}
