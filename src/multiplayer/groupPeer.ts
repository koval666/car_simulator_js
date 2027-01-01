import type { BarrierContacts } from '../physics/collision'
import { OpponentView } from './drivePose'
import { addDelta, freshMs, motion, sample, shifted } from './grDriveContact'
import { advance, nextClockOffsetMs, predictPose, type DriveSample } from './grPrediction'
import { bodyCenter, PairContact } from './grSpatial'
import type { ContactBatch } from './groupContacts'
import { botFadeMs, type GroupDecision, type GroupSlot, type GroupSnapshot } from './groupTypes'
import type { OpponentPose } from './types'
import { decodeWheelMotion, forwardSpeed } from './wheelMotion'

export const recoveryMs = 100
const handoverMs = 600

export class GroupPeer {
    private readonly history: DriveSample[] = []
    private readonly view = new OpponentView()
    private bot = false
    private stoppedGeneration = 0
    private appearance = 0
    private freshSince = Infinity
    private targetOffset = 0
    private retained?: { time: number, hz: number, generation: number, until: number }
    readonly pending: GroupDecision[] = []
    offset = 0
    connected = false
    contacts = 0
    latest?: Pick<GroupSnapshot, 'vehicleId' | 'time' | 'hz' | 'step' | 'sequence' | 'paused'
        | 'generation' | 'generations' | 'flags' | 'grants'>
    fresh = false

    constructor(readonly slot: GroupSlot) {}

    get stopped() {
        return this.latest ? this.latest.paused : this.stoppedGeneration > 0
    }

    link(connected: boolean, offset: number, bot: boolean, time: number) {
        if (this.connected !== connected || this.bot !== bot) {
            const retiring = this.bot && !bot && !connected
            this.clear(retiring ? time : undefined, retiring ? botFadeMs : handoverMs)
            this.bot = bot
            this.connected = connected
            this.stoppedGeneration = 0
            this.contacts = 0
            this.offset = offset
        }
        this.targetOffset = offset
    }

    clear(retainFrom?: number, duration = handoverMs) {
        const retainedPose = retainFrom !== undefined && this.connected ? this.view.visible(false) : undefined
        if (retainFrom !== undefined && retainedPose && this.latest && !this.latest.paused) {
            const { time, hz, generation } = this.latest
            this.retained = { time, hz, generation, until: retainFrom + duration }
        } else {
            this.retained = undefined
        }

        this.history.length = 0
        this.pending.length = 0
        this.latest = undefined
        this.freshSince = Infinity
        this.fresh = false
        this.view.reset(this.retained ? retainedPose : undefined)
    }

    stop(generation: number) {
        this.stoppedGeneration = Math.max(this.stoppedGeneration, generation)
        const current = this.latest ?? this.retained
        if (current && current.generation <= generation) this.clear()
    }

    receive(snapshot: GroupSnapshot) {
        if (!this.connected || snapshot.generation <= this.stoppedGeneration) return
        const latest = this.latest
        if (latest && snapshot.generation < latest.generation) return
        const time = snapshot.time - this.offset
        if (latest && snapshot.generation === latest.generation
            && (snapshot.vehicleId !== latest.vehicleId || snapshot.sequence <= latest.sequence
                || snapshot.step <= latest.step || time <= latest.time)) return

        const replaceRetained = !!this.retained && !snapshot.paused
        const interval = 1000 / snapshot.hz
        const restart = !latest || snapshot.generation !== latest.generation
            || time - latest.time > Math.max(freshMs, interval + recoveryMs)
        if (restart) {
            this.appearance++
            this.clear()
        }
        if (snapshot.paused !== latest?.paused) {
            this.view.reset()
        }
        const { vehicleId, hz, step, sequence, paused, generation, generations, flags, grants } = snapshot
        this.latest = { vehicleId, time, hz, step, sequence, paused, generation, generations, flags, grants }
        while (this.pending.length && this.pending[0].decision <= snapshot.decision) this.pending.shift()
        const pose = sample(snapshot)
        pose.ms = time
        pose.wheels = decodeWheelMotion(snapshot.wheelMotion, pose)
        this.history.push(pose)
        if (replaceRetained) this.view.reset(pose)
        if (this.history.length > 20) this.history.shift()
        return restart ? 'restart' : 'continue'
    }

    predict(ms: number, batch?: ContactBatch) {
        this.offset = nextClockOffsetMs(this.offset, this.targetOffset)
        const prediction = predictPose(this.history, ms)
        const expired = this.pending.length && ms - this.pending[0].time > 2 * freshMs
        if (!prediction?.reliable || expired || this.latest?.hz === 2) {
            this.freshSince = Infinity
            this.pending.length = 0
        } else {
            this.freshSince = Math.min(ms, this.freshSince)
        }
        this.fresh = ms - this.freshSince >= recoveryMs
        if (!prediction) return
        if (!this.pending.length && !batch) return prediction.pose

        const delta = motion()
        for (const event of this.pending) addDelta(delta, event.change, ms - event.time)
        if (batch) addDelta(delta, batch.changes[this.slot], ms - batch.time)
        return shifted(prediction.pose, delta)
    }

    show(own: DriveSample, pose: DriveSample, active: boolean) {
        const latest = this.latest
        if (!latest || latest.paused) return
        if (latest.hz === 2) {
            const age = Math.max(0, own.ms - latest.time)
            const latestPose = this.history[this.history.length - 1]
            this.view.reset(advance(latestPose, Math.min(age, 1000 / latest.hz + recoveryMs)))
        } else {
            this.view.update(own, pose, this.fresh, active)
        }
    }

    display(time: number, active: boolean, own?: DriveSample, barriers?: BarrierContacts) {
        const ghost = !active
        const source = this.latest ?? this.retained
        const ageMs = source ? Math.max(0, time - source.time) : null
        const interval = 1000 / (source?.hz ?? 60)
        const hideAfter = Math.max(800, 2 * interval + 200)
        const remaining = Math.min(hideAfter - (ageMs ?? 0), (this.retained?.until ?? Infinity) - time)
        const opacity = Math.min(1, Math.max(0, remaining / (this.connected ? 100 : botFadeMs)))
        const pose = this.view.visible(active, this.history.at(-1), barriers)
        let remote: OpponentPose | null = null
        let gap: number | null = null
        if (pose && source && opacity > 0) {
            const { x, z } = bodyCenter(pose)
            const { y, pitch, roll } = pose.elevation
            remote = {
                vehicleId: pose.vehicle.id, x, y, z, pitch, roll, yaw: pose.yaw, speed: forwardSpeed(pose),
                wheels: this.latest && (ageMs ?? 0) <= Math.max(freshMs, interval + recoveryMs)
                    ? pose.wheels : undefined,
                steer: pose.steering, brake: !!pose.brake,
                ghost, generation: this.appearance, alpha: (ghost ? .46 : 1) * opacity,
            }
            if (own) gap = new PairContact(own, pose).gap
        }
        return { slot: this.slot, remote, ghost, contacts: this.contacts, gap, ageMs }
    }
}
