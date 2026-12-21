import { OpponentView } from './drivePose'
import { addDelta, freshMs, motion, sample, shifted } from './grDriveContact'
import { predictPose, type DriveSample } from './grPrediction'
import { bodyCenter, PairContact } from './grSpatial'
import type { ContactBatch } from './groupContacts'
import type { GroupDecision, GroupSlot, GroupSnapshot } from './groupTypes'
import type { OpponentPose } from './types'

export const recoveryMs = 100

export class GroupPeer {
    private readonly history: DriveSample[] = []
    private readonly view = new OpponentView()
    private stoppedGeneration = 0
    private freshSince = Infinity
    private targetOffset = 0
    private remote?: DriveSample
    readonly pending: GroupDecision[] = []
    offset = 0
    connected = false
    contacts = 0
    latest?: GroupSnapshot
    fresh = false

    constructor(readonly slot: GroupSlot) {}

    link(connected: boolean, offset: number) {
        if (this.connected !== connected) {
            this.connected = connected
            this.stoppedGeneration = 0
            this.contacts = 0
            this.offset = offset
            this.clear()
        }
        this.targetOffset = offset
    }

    clear() {
        this.history.length = 0
        this.pending.length = 0
        this.latest = undefined
        this.remote = undefined
        this.freshSince = Infinity
        this.fresh = false
        this.view.reset()
    }

    stop(generation: number) {
        this.stoppedGeneration = Math.max(this.stoppedGeneration, generation)
        if (this.latest && this.latest.generation <= generation) this.clear()
    }

    receive(snapshot: GroupSnapshot) {
        if (!this.connected || snapshot.generation <= this.stoppedGeneration) return
        const latest = this.latest
        if (latest && snapshot.generation < latest.generation) return
        const time = snapshot.time - this.offset
        if (latest && snapshot.generation === latest.generation
            && (snapshot.sequence <= latest.sequence || time <= latest.time)) return

        const restart = !latest || snapshot.generation !== latest.generation || time - latest.time > freshMs
        if (restart) this.clear()
        if (snapshot.paused !== latest?.paused) {
            this.remote = undefined
            this.view.reset()
        }
        this.latest = { ...snapshot, time }
        while (this.pending.length && this.pending[0].decision <= snapshot.decision) this.pending.shift()
        this.history.push(sample(this.latest))
        if (this.history.length > 20) this.history.shift()
        return restart ? 'restart' : 'continue'
    }

    predict(ms: number, batch?: ContactBatch) {
        this.offset += Math.max(-.02, Math.min(.02, this.targetOffset - this.offset))
        const prediction = predictPose(this.history, ms)
        const expired = this.pending.length && ms - this.pending[0].time > 2 * freshMs
        if (!prediction?.reliable || expired) {
            this.freshSince = Infinity
            this.pending.length = 0
        } else {
            this.freshSince = Math.min(ms, this.freshSince)
        }
        this.fresh = ms - this.freshSince >= recoveryMs
        if (!prediction) return
        if (!this.pending.length && !batch) return prediction.pose

        const delta = motion()
        for (const event of this.pending) addDelta(delta, event.changes[this.slot], ms - event.time)
        if (batch) addDelta(delta, batch.changes[this.slot], ms - batch.time)
        return shifted(prediction.pose, delta)
    }

    show(own: DriveSample, pose: DriveSample) {
        if (!this.latest?.paused) this.remote = this.view.visible(own, pose, this.fresh)
    }

    display(own: DriveSample, ghost: boolean) {
        const ageMs = this.latest ? Math.max(0, own.ms - this.latest.time) : null
        const opacity = Math.min(1, Math.max(0, (800 - (ageMs ?? 0)) / 100))
        const pose = this.remote
        let remote: OpponentPose | null = null
        let gap: number | null = null
        if (pose && this.latest && opacity > 0) {
            const { x, z } = bodyCenter(pose)
            const { y, pitch, roll } = pose.elevation
            remote = {
                x, y, z, pitch, roll, yaw: pose.yaw, speed: pose.speed,
                steer: pose.steering, brake: !!pose.brake,
                ghost, generation: this.latest.generation, alpha: (ghost ? .46 : 1) * opacity,
            }
            gap = new PairContact(own, pose).gap
        }
        return { slot: this.slot, remote, ghost, contacts: this.contacts, gap, ageMs }
    }
}
