import type { Dynamics } from '../physics/dynamics'
import { vehicles } from '../vehicle/catalog'
import { releaseGap } from './grContact'
import { predictPose, type DriveSample } from './grPrediction'
import { applyMotion, GrSteps, motion as planarMotion, offsetPose } from './grSteps'
import { PairContact } from './grSpatial'
import type { DriveClaim, DriveDecision, DriveEvent, DriveSnapshot, Response } from './types'

type Impact = NonNullable<ReturnType<PairContact['resolve']>>
type Motion = Response & { yaw: number }

export function motion(): Motion {
    return { ...planarMotion(), y: 0, vy: 0 }
}

export const freshMs = 250

export function sample(state: Omit<DriveSnapshot, 'peerGeneration'> | DriveClaim): DriveSample {
    const { x, z, yaw, vx, vz, spin, time } = state
    return {
        vehicle: vehicles.find(vehicle => vehicle.id === state.vehicleId)!,
        ms: time, x, z, yaw, vx, vz, yawRate: spin, speed: Math.hypot(vx, vz),
        elevation: { y: state.y, vy: state.vy, pitch: state.pitch, roll: state.roll },
        steering: 'steer' in state ? state.steer : 0, brake: Number('brake' in state && state.brake), torqueNm: 0,
    }
}

export function state(pose: DriveSample) {
    const { x, z, yaw, vx, vz, yawRate, ms } = pose
    return {
        vehicleId: pose.vehicle.id, ...pose.elevation, x, z, yaw: Math.atan2(Math.sin(yaw), Math.cos(yaw)),
        vx, vz, spin: yawRate, time: ms
    }
}

export function addDelta(total: Motion, delta: Response, elapsedMs: number, sign = 1) {
    const seconds = elapsedMs / 1000
    total.x += sign * (delta.x + seconds * delta.vx)
    total.y += sign * (delta.y + seconds * delta.vy)
    total.vy += sign * delta.vy
    total.z += sign * (delta.z + seconds * delta.vz)
    total.yaw += sign * seconds * delta.spin
    total.vx += sign * delta.vx
    total.vz += sign * delta.vz
    total.spin += sign * delta.spin
}

export function correct(car: Dynamics, delta: Motion) {
    const factor = Math.min(1, .08 / Math.hypot(delta.x, delta.y, delta.z))
    delta.x *= factor
    car.center.y += delta.y * factor
    car.linear.y += delta.vy
    delta.z *= factor
    delta.yaw = Math.max(-.04, Math.min(.04, delta.yaw))
    applyMotion(car, 0, delta, true)
}

export function shifted(pose: DriveSample, delta: Motion) {
    const result = offsetPose({ ...pose, ms: 0 }, delta)
    const { y, vy } = pose.elevation
    return { ...result, ms: pose.ms, elevation: { ...pose.elevation, y: y + delta.y, vy: vy + delta.vy } }
}

export class DriveContacts {
    private readonly solver = new GrSteps()
    private readonly history: DriveSample[] = []
    private readonly sent: DriveDecision[] = []
    private pending?: DriveDecision
    private prediction?: Impact
    private lastTouch = -Infinity
    private activeSince = Infinity
    private confirmedAt = -Infinity
    contacts = 0
    decision = 0

    constructor(private readonly host: boolean,
        private readonly send: (event: DriveEvent) => void,
        private readonly log: (message: string) => void) {}

    reset() {
        this.activeSince = Infinity
        this.solver.reset()
        this.history.length = 0
        this.sent.length = 0
        this.pending = undefined
        this.prediction = undefined
        this.lastTouch = -Infinity
    }

    acknowledge(snapshot: DriveSnapshot) {
        if (!this.host && this.activeSince === Infinity) this.decision = Math.max(this.decision, snapshot.decision)
        while (this.sent.length && this.sent[0].decision <= snapshot.decision) this.sent.shift()
    }

    expired(ms: number) {
        if (this.prediction && ms - this.prediction.ms > freshMs) return true
        return this.sent.length > 0 && ms - this.sent[0].time > 2 * freshMs
    }

    project(pose: DriveSample) {
        if (!this.prediction && !this.sent.length && !this.pending) return pose

        const delta = motion()
        if (this.prediction) {
            addDelta(delta, this.prediction.responses[0], pose.ms - this.prediction.ms)
        }
        for (const event of this.sent) addDelta(delta, event.change, pose.ms - event.time)
        if (this.pending) addDelta(delta, this.pending.change, pose.ms - this.pending.time)
        return shifted(pose, delta)
    }

    snapshot(pose: DriveSample) {
        if (!this.prediction) return pose

        const delta = motion()
        addDelta(delta, this.prediction.responses[1], pose.ms - this.prediction.ms, -1)
        return shifted(pose, delta)
    }

    step(own: DriveSample,
        other: DriveSample,
        car: Dynamics,
        generation: number,
        latest: DriveSnapshot) {
        this.activeSince = Math.min(this.activeSince, own.ms)
        if (this.host) {
            this.history.push(own)
            if (this.history[0].ms < own.ms - freshMs) this.history.shift()
        } else if (this.prediction || latest.decision > this.decision) {
            return
        }

        const pair = this.host ? new PairContact(own, other) : new PairContact(other, own)
        const gap = pair.gap
        if (gap > releaseGap && (gap > .03 || own.ms - this.lastTouch > 120)) {
            if (this.lastTouch !== -Infinity) this.solver.reset()
            this.lastTouch = -Infinity
            return
        }
        if (gap > 0) return

        const hit = pair.resolve(this.solver)
        if (!hit) return
        this.lastTouch = own.ms
        if (this.host) {
            this.confirm(hit, car, generation, latest.generation, own.ms)
        } else if (hit.contact.started && own.ms - this.confirmedAt > 20) {
            this.prediction = hit
            correct(car, { ...hit.responses[1], yaw: 0 })
            this.send({
                type: 'claim', ...state(own), hostGeneration: latest.generation,
                guestGeneration: generation, decision: this.decision,
            })
            this.log(`Заявка на контакт, зазор ${gap.toFixed(3)} м`)
        }
    }

    receiveClaim(claim: DriveClaim, car: Dynamics, ms: number, remote: DriveSample[]) {
        if (!this.host) return
        this.flush()
        if (claim.decision !== this.decision) return
        const time = Math.min(ms, claim.time)
        const own = predictPose(this.history, time)?.pose
        const expected = predictPose(remote, time)?.pose
        const guest = sample(claim)
        if (own && expected && guest.vehicle === expected.vehicle
            && claim.time >= this.activeSince && Math.abs(ms - claim.time) <= freshMs
            && Math.hypot(guest.x - expected.x, guest.elevation.y - expected.elevation.y, guest.z - expected.z) < .5
            && Math.hypot(guest.vx - expected.vx, guest.elevation.vy - expected.elevation.vy, guest.vz - expected.vz) < 4) {
            const hit = new PairContact(own, guest).resolve(this.solver)
            if (hit) {
                this.lastTouch = ms
                this.confirm(hit, car, claim.hostGeneration, claim.guestGeneration, ms)
                return
            }
        }

        this.send({
            type: 'decision', decision: ++this.decision, time: ms, accepted: false,
            hostGeneration: claim.hostGeneration, guestGeneration: claim.guestGeneration,
            contacts: this.contacts, change: motion(),
        })
        this.log('Заявка отклонена по истории машин')
    }

    private confirm(hit: Impact,
        car: Dynamics,
        hostGeneration: number,
        guestGeneration: number,
        ms: number) {

        const local = motion()
        addDelta(local, hit.responses[0], ms - hit.ms)
        correct(car, local)
        if (hit.contact.started) {
            this.flush()
            this.contacts++
            this.log(`Контакт №${this.contacts}, сближение ${hit.contact.closingSpeed.toFixed(1)} м/с`)
        }

        const change = motion()
        if (this.pending) addDelta(change, this.pending.change, hit.ms - this.pending.time)
        addDelta(change, hit.responses[1], 0)
        this.pending = {
            type: 'decision', time: hit.ms, decision: this.decision + 1, contacts: this.contacts,
            hostGeneration, guestGeneration, accepted: true, change,
        }
        if (hit.contact.started) this.flush()
    }

    flush() {
        if (!this.pending) return
        this.decision = this.pending.decision
        this.sent.push(this.pending)
        this.send(this.pending)
        this.pending = undefined
    }

    receiveDecision(event: DriveDecision, car: Dynamics, ms: number) {
        if (this.host || event.decision <= this.decision) return
        this.decision = event.decision
        const prediction = this.prediction
        this.prediction = undefined
        if (event.time < this.activeSince || Math.abs(ms - event.time) > freshMs) return

        const delta = motion()
        if (event.accepted) addDelta(delta, event.change, ms - event.time)
        if (prediction) addDelta(delta, prediction.responses[1], ms - prediction.ms, -1)
        correct(car, delta)
        this.confirmedAt = ms
        if (event.contacts > this.contacts || prediction) {
            const title = event.accepted ? `Контакт №${event.contacts}` : 'Заявка отклонена'
            const latency = Math.max(0, ms - (prediction?.ms ?? event.time))
            this.log(`${title}, решение за ${Math.round(latency)} мс, поправка ${Math.hypot(delta.vx, delta.vz).toFixed(2)} м/с`)
        }
        this.contacts = event.contacts
    }
}
