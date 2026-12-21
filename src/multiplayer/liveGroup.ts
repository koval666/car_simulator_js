import type { Dynamics } from '../physics/dynamics'
import { stepsPerSecond } from '../simulation/clock'
import { DriveSampler } from './drivePose'
import { addDelta, correct, freshMs, motion, state } from './grDriveContact'
import type { DriveSample } from './grPrediction'
import { PairContact } from './grSpatial'
import { ContactBatch, GroupContacts, nearby, pairs } from './groupContacts'
import { GroupPeer, recoveryMs } from './groupPeer'
import {
    involving, pairBit, slots, type GroupDecision, type GroupDisplay, type GroupEvent,
    type GroupMessage, type GroupSlot, type GroupSnapshot,
} from './groupTypes'

const moving = 8
const idleMs = 60_000
const publishHz = 60
const publishMs = 1000 / publishHz
const stepMs = 1000 / stepsPerSecond

export class LiveGroup {
    private readonly sampler = new DriveSampler()
    private readonly members = slots.map(slot => new GroupPeer(slot))
    private readonly peers: GroupPeer[]
    private readonly since = [Infinity, Infinity, Infinity]
    private host: GroupSlot = 0
    private solver?: GroupContacts
    private batch?: ContactBatch
    private stopped = false
    private nextService = 0
    private drivingSince = -Infinity
    private groupStep = 0
    private time = 0
    private movedAt = -Infinity
    private sequence = 0
    private decision = 0
    private readonly grants = [0, 0, 0]
    private active = 0
    private flags = 0

    constructor(private readonly slot: GroupSlot,
        private car: Dynamics,
        public generation: number,
        private readonly emit: (output: GroupMessage) => void,
        limit: 2 | 3 = 3) {

        this.peers = this.members.filter(peer => peer.slot !== slot && peer.slot < limit)
    }

    link(slot: GroupSlot, connected: boolean, offsetMs: number, host: GroupSlot) {
        if (slot === this.slot) return
        const peer = this.members[slot]
        const joined = connected && !peer.connected
        peer.link(connected, offsetMs)
        if (!connected) this.revoke(slot)
        if (host !== this.host) {
            this.host = host
            if (this.stopped && this.slot === host) this.generation++
            this.decision = 0
            this.clear()
        }
        if (joined && this.stopped && this.slot !== this.host) this.sendStop()
    }

    private sendStop() {
        this.emit({ type: 'groupEvent', event: { type: 'stop', slot: this.slot, generation: this.generation } })
    }

    stop() {
        if (this.stopped) return
        this.stopped = true
        if (this.slot !== this.host) {
            this.clear()
            this.sendStop()
            return
        }

        if (this.batch) this.flush(this.batch)
        this.nextService = 0
        this.movedAt = -Infinity
        this.flags = 0
        this.revokePairs(involving(this.slot))
    }

    resume() {
        if (!this.stopped) return
        this.stopped = false
        if (this.slot === this.host) this.drivingSince = Infinity
        else this.reset(this.car)
    }

    reset(car: Dynamics) {
        this.car = car
        this.generation++
        this.sequence = 0
        this.movedAt = -Infinity
        this.clear()
    }

    private clear() {
        this.active = this.flags = 0
        this.grants.fill(0)
        this.since.fill(Infinity)
        this.solver?.reset()
        this.batch = undefined
        for (const peer of this.peers) peer.clear()
    }

    private revoke(slot: GroupSlot) {
        this.revokePairs(slot === this.host ? 7 : involving(slot))
    }

    private revokePairs(mask: number) {
        this.flags &= ~mask
        for (const i of slots) {
            if (mask & (1 << i)) this.grants[i] = 0
        }
        this.active &= ~mask
        for (const peer of this.peers) {
            if (mask & pairBit(this.slot, peer.slot)) this.since[peer.slot] = Infinity
        }
    }

    receive(snapshot: GroupSnapshot) {
        if (snapshot.slot === this.slot || snapshot.host !== this.host) return
        if (this.stopped && this.slot !== this.host) return
        const peer = this.members[snapshot.slot]
        if (peer.receive(snapshot) !== 'restart') return
        this.revoke(peer.slot)
        if (peer.slot === this.host) this.decision = snapshot.decision
    }

    receiveEvent(event: GroupEvent) {
        const peer = this.members[event.slot]
        if (!peer.connected || (this.stopped && this.slot !== this.host)) return
        if (event.type === 'stop') {
            peer.stop(event.generation)
            if (!peer.latest) this.revoke(peer.slot)
            return
        }
        if (event.slot !== this.host || event.decision <= this.decision) return
        if (event.generations[this.host] !== peer.latest?.generation) return

        this.decision = event.decision
        const time = event.time - peer.offset
        if (Math.abs(this.time - time) > freshMs || event.generations[this.slot] !== this.generation) return

        const involved = event.pairs & involving(this.slot)
        let allowed = 0
        for (const other of this.peers) {
            const bit = pairBit(this.slot, other.slot)
            if ((involved & this.active & bit) && time >= this.since[other.slot]
                && event.grants[this.slot + other.slot - 1] === this.grants[this.slot + other.slot - 1]
                && event.generations[other.slot] === other.latest?.generation) allowed |= bit
        }
        if (!allowed) return
        let change = event.changes[this.slot]
        if (allowed !== involved) {
            const single = event.singles.find(item => item.pair === allowed)
            if (!single) return
            const first = pairs.find(([a, b]) => pairBit(a, b) === allowed)![0]
            change = this.slot === first ? single.first : single.second
        }
        const delta = motion()
        addDelta(delta, change, this.time - time)
        correct(this.car, delta)
        this.count(event.started & allowed)
    }

    private count(started: number) {
        for (const peer of this.peers) {
            if (started & pairBit(this.slot, peer.slot)) peer.contacts++
        }
    }

    private generationAt(slot: GroupSlot) {
        return slot === this.slot ? this.generation : this.members[slot].latest?.generation ?? 0
    }

    private requests(a: GroupSlot, b: GroupSlot) {
        const bit = pairBit(a, b)
        if (a === this.slot) return !!(this.flags & bit)
        const peer = this.members[a]
        const latest = peer.latest
        return peer.fresh && latest && latest.generations[b] === this.generationAt(b)
            && !!(latest.flags & moving) && !!(latest.flags & bit)
    }

    private updateAdmission(poses: DriveSample[]) {
        this.flags = !this.stopped && this.time - this.drivingSince >= recoveryMs
            && this.time - this.movedAt < idleMs ? moving : 0
        if (this.flags) {
            for (const peer of this.peers) {
                if (!peer.fresh || !peer.latest || !(peer.latest.flags & moving)) continue
                this.flags |= pairBit(this.slot, peer.slot)
            }
        }

        let active = 0
        for (const index of slots) {
            const [a, b] = pairs[index]
            const bit = pairBit(a, b)
            const grant = this.grantFor(index, poses)
            this.grants[index] = grant
            if (!grant) continue
            if (this.slot === this.host && !this.confirmed(index, grant)) continue
            active |= bit
        }
        for (const peer of this.peers) {
            const bit = pairBit(this.slot, peer.slot)
            if (!(active & bit)) this.since[peer.slot] = Infinity
            else if (!(this.active & bit)) this.since[peer.slot] = this.time
        }
        this.active = active
    }

    private confirmed(index: number, grant: number) {
        const [a, b] = pairs[index]
        return (a === this.slot || this.members[a].latest?.grants[index] === grant)
            && (b === this.slot || this.members[b].latest?.grants[index] === grant)
    }

    private grantFor(index: number, poses: DriveSample[]) {
        const [a, b] = pairs[index]
        if (!this.requests(a, b) || !this.requests(b, a)) return 0

        const coordinator = this.host === this.slot
        const host = this.members[this.host]
        if (!coordinator && (!host.fresh || !host.latest?.grants[index]
            || host.latest.generations[a] !== this.generationAt(a)
            || host.latest.generations[b] !== this.generationAt(b))) return 0

        const previous = this.grants[index]
        const grant = coordinator ? previous || this.sequence + 1 : host.latest!.grants[index]
        const active = !!(this.active & pairBit(a, b))
        if (active && coordinator && !this.confirmed(index, grant)) return 0
        if ((!active || grant !== previous) && nearby(poses[a], poses[b])
            && new PairContact(poses[a], poses[b]).gap <= .1) return 0
        return grant
    }

    step(step: number, dueMs: number, brake: number) {
        if (this.stopped || !this.peers.some(peer => peer.connected)) return
        this.groupStep = Math.max(step, this.groupStep + 1)
        this.drivingSince = Math.min(dueMs, this.drivingSince)
        const own = this.sampler.capture(this.car, dueMs, brake)
        if (own.speed > .25) this.movedAt = dueMs
        this.updateGroup(own)
        if (step * publishHz % stepsPerSecond < publishHz) {
            this.sendSnapshot(this.sampler.capture(this.car, dueMs, brake))
        }
    }

    serveGuests(now: number) {
        if (!this.stopped || this.slot !== this.host || now < this.nextService) return
        if (!this.peers.some(peer => peer.connected)) return

        if (now - this.nextService >= publishMs) this.nextService = now
        this.nextService += publishMs
        const own = this.sampler.capture(this.car, now, 0)
        own.vx = own.vz = own.yawRate = own.elevation.vy = own.speed = 0
        if (this.active) {
            const start = Math.max(this.time, now - 2 * publishMs)
            for (let ms = start + stepMs; ms < now; ms += stepMs) {
                this.updateGroup({ ...own, ms })
            }
        }
        this.updateGroup(own)
        this.groupStep++
        this.sendSnapshot(own)
    }

    private updateGroup(own: DriveSample) {
        this.time = own.ms
        const poses = [own, own, own]
        for (const peer of this.peers) {
            if (!peer.connected) continue
            const pose = peer.predict(own.ms, this.batch)
            if (!pose) continue
            poses[peer.slot] = pose
            if (!this.stopped) peer.show(own, pose)
        }
        this.updateAdmission(poses)
        if (this.host === this.slot) this.resolve(poses)
    }

    private sendSnapshot(own: DriveSample) {
        const generations = slots.map(slot => this.generationAt(slot))
        if (this.batch) this.flush(this.batch)
        const snapshot: GroupSnapshot = {
            ...state(own), sequence: ++this.sequence,
            slot: this.slot, host: this.host, generation: this.generation, generations,
            step: this.groupStep, flags: this.flags, grants: this.grants.slice(), decision: this.decision,
            steer: own.steering, brake: own.brake > 0, paused: this.stopped,
        }
        this.emit({ type: 'groupSnapshot', snapshot })
    }

    private resolve(poses: DriveSample[]) {
        if (!this.active) {
            this.solver?.reset()
            return
        }
        this.solver ??= new GroupContacts()
        const hit = this.solver.resolve(poses, this.active)
        if (!hit) return

        this.batch ??= new ContactBatch(this.time, slots.map(slot => this.generationAt(slot)), this.grants.slice())
        this.batch.append(hit)
        if (hit.pairs & involving(this.slot)) {
            correct(this.car, { ...hit.changes[this.slot], yaw: 0 })
            this.count(hit.started)
        }
    }

    private flush(batch: ContactBatch) {
        const event: GroupDecision = {
            type: 'impact', slot: this.slot, time: batch.time, decision: ++this.decision, generations: batch.generations,
            grants: batch.grants, pairs: batch.pairs, started: batch.started, changes: batch.changes,
            singles: batch.singles.length > 1 ? batch.singles : [],
        }
        this.batch = undefined
        for (const peer of this.peers) {
            if ((event.pairs & involving(peer.slot)) && event.generations[peer.slot] === peer.latest?.generation) {
                peer.pending.push(event)
            }
        }
        this.emit({ type: 'groupEvent', event })
    }

    display(): GroupDisplay {
        const own = this.sampler.capture(this.car, this.time, 0)
        return {
            host: this.host,
            opponents: this.peers.map(peer => peer.display(own, !(this.active & pairBit(this.slot, peer.slot)))),
        }
    }
}
