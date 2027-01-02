import type { Dynamics } from '../physics/dynamics'
import { dt, stepsPerSecond } from '../simulation/clock'
import { BotDrive } from './botDrive'
import type { BotLine } from './botLine'
import { DriveSampler } from './drivePose'
import { addDelta, correct, freshMs, motion, state } from './grDriveContact'
import type { DriveSample } from './grPrediction'
import { PairContact } from './grSpatial'
import { ContactBatch, GroupContacts, nearby } from './groupContacts'
import { GroupPeer, recoveryMs } from './groupPeer'
import { Slipstream } from './slipstream'
import { encodeWheelMotion } from './wheelMotion'
import {
    pairIndex, pairs, slots, trioSlots, type BotFrame, type BotLink, type GroupDisplay, type GroupEvent, type GroupPair,
    type GroupMessage, type GroupSlot, type GroupSnapshot,
} from './groupTypes'

const idleMs = 60_000
const entryProtectionSteps = 3 * stepsPerSecond

function separated(a: DriveSample, b: DriveSample) {
    return !nearby(a, b) || new PairContact(a, b).gap > .1
}
const wakeHz = 60
const publishHz = 60
const publishMs = 1000 / publishHz
const stepMs = 1000 / stepsPerSecond

export class LiveGroup {
    private readonly slipstream?: Slipstream
    private readonly sampler = new DriveSampler()
    private readonly bots = new Map<GroupSlot, BotDrive>()
    private botTime = 0
    private readonly members: GroupPeer[]
    private readonly pairs: GroupPair[]
    private readonly localPairs: GroupPair[]
    private readonly peers: GroupPeer[]
    private readonly since: number[]
    private host: GroupSlot = 0
    private epoch = 0
    private publishStart?: number = 0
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
    private readonly grants: number[]
    private readonly active = new Set<number>()
    private flags = 0
    private protectionSteps?: number

    constructor(private readonly slot: GroupSlot,
        private car: Dynamics,
        public generation: number,
        private readonly emit: (output: GroupMessage) => void,
        limit?: number,
        private readonly line?: BotLine) {

        if (limit !== undefined) this.slipstream = new Slipstream()
        this.members = slots.slice(0, limit ?? trioSlots.length).map(i => new GroupPeer(i))
        this.peers = this.members.filter(peer => peer.slot !== slot)
        this.pairs = pairs.filter(pair => pair.b < this.members.length)
        this.localPairs = this.pairs.filter(pair => pair.a === slot || pair.b === slot)
        this.grants = this.pairs.map(() => 0)
        this.since = this.members.map(() => Infinity)
    }

    protectEntry() {
        this.protectionSteps = entryProtectionSteps
    }

    private entryClear(poses: DriveSample[]) {
        const own = poses[this.slot]
        for (const peer of this.peers) {
            if (!peer.connected) {
                if (peer.slot === this.host) return false
                continue
            }
            if (peer.stopped) continue
            const other = poses[peer.slot]
            if (own === other || !peer.latest) return false
            if (!peer.fresh && (peer.latest.hz !== 2 || this.time - peer.latest.time > 500 || nearby(own, other))) return false
            if (!separated(own, other)) return false
        }
        return true
    }

    get dragReduction() { return this.slipstream?.reduction ?? 0 }

    get hostsBots() {
        return !!this.line && this.slot === this.host
    }

    link(slot: GroupSlot,
        connected: boolean,
        offsetMs: number,
        host: GroupSlot,
        bot?: BotLink,
        epoch = 0) {

        if (slot === this.slot) return false
        const hostChanged = host !== this.host || epoch !== this.epoch
        if (hostChanged && this.host === this.slot) {
            if (this.batch) this.flush(this.batch)
            this.bots.clear()
        }
        const peer = this.members[slot]
        const joined = connected && !peer.connected
        if (connected && bot && host === this.slot && this.line) {
            if (!this.bots.has(slot)) this.bots.set(slot, new BotDrive(this.line, bot.index, bot.saved))
        } else {
            this.bots.delete(slot)
        }
        peer.link(connected, offsetMs, !!bot, this.time)
        if (!connected) this.revoke(slot)
        if (hostChanged) {
            this.host = host
            this.epoch = epoch
            this.publishStart = undefined
            this.nextService = 0
            if (this.stopped && this.slot === host) this.generation++
            this.decision = 0
            this.clear(this.time)
        }
        if (this.stopped && this.slot !== this.host && (joined || connected && slot === host)) this.sendStop()
        return hostChanged
    }

    private sendStop() {
        const event = { type: 'stop' as const, slot: this.slot, generation: this.generation }
        this.emit({ type: 'groupEvent', event, epoch: this.epoch })
    }

    stop() {
        if (this.stopped) return
        this.stopped = true
        this.slipstream?.reset()
        if (this.slot !== this.host) {
            this.clear()
            this.sendStop()
            return
        }

        this.nextService = 0
        this.suspendContacts()
    }

    suspendContacts() {
        if (this.batch) this.flush(this.batch)
        this.drivingSince = Infinity
        this.movedAt = -Infinity
        this.flags = 0
        this.revoke(this.slot)
    }

    resume() {
        if (!this.stopped) return
        this.stopped = false
        if (this.slot === this.host) this.drivingSince = Infinity
        else this.reset(this.car)
    }

    reset(car: Dynamics) {
        this.slipstream?.reset()
        this.car = car
        this.generation++
        this.sequence = 0
        this.movedAt = -Infinity
        this.clear()
    }

    private clear(hostChangedAt?: number) {
        this.active.clear()
        this.flags = 0
        this.grants.fill(0)
        this.since.fill(Infinity)
        this.solver?.reset()
        this.batch = undefined
        for (const peer of this.peers) peer.clear(hostChangedAt)
    }

    private revoke(slot: GroupSlot) {
        const lostHost = slot === this.host && slot !== this.slot
        for (const { a, b, index } of this.pairs) {
            if (!lostHost && a !== slot && b !== slot) continue
            this.grants[index] = 0
            this.active.delete(index)
            if (a === this.slot) this.since[b] = Infinity
            if (b === this.slot) this.since[a] = Infinity
        }
        this.flags &= ~(1 << slot)
    }

    receive(snapshot: GroupSnapshot) {
        if (snapshot.slot === this.slot || snapshot.host !== this.host || snapshot.epoch !== this.epoch) return
        if (this.stopped && this.slot !== this.host) return
        const peer = this.members[snapshot.slot]
        if (peer.receive(snapshot) !== 'restart') return
        this.revoke(peer.slot)
        if (peer.slot === this.host) this.decision = snapshot.decision
    }

    receiveEvent(event: GroupEvent, epoch: number) {
        if (epoch !== this.epoch) return
        const peer = this.members[event.slot]
        if (!peer.connected || (this.stopped && this.slot !== this.host)) return
        if (event.type === 'stop') {
            peer.stop(event.generation)
            if (!peer.latest) this.revoke(peer.slot)
            return
        }
        if (event.slot !== this.host || event.decision <= this.decision) return
        if (event.recipient !== this.slot || event.hostGeneration !== peer.latest?.generation) return

        this.decision = event.decision
        const time = event.time - peer.offset
        if (Math.abs(this.time - time) > freshMs || event.generation !== this.generation) return

        const allowed = event.contacts.filter(hit => {
            const index = pairIndex(this.slot, hit.peer)
            return this.active.has(index) && time >= this.since[hit.peer] && hit.grant === this.grants[index]
                && hit.generation === this.members[hit.peer].latest?.generation
        })
        if (!allowed.length) return

        const delta = motion()
        if (allowed.length === event.contacts.length) {
            addDelta(delta, event.change, this.time - time)
        } else {
            for (const hit of allowed) addDelta(delta, hit.single!, this.time - time)
        }
        correct(this.car, delta)
        for (const hit of allowed) {
            if (hit.started) this.members[hit.peer].contacts++
        }
    }

    private generationAt(slot: GroupSlot) {
        return slot === this.slot ? this.generation : this.members[slot].latest?.generation ?? 0
    }

    private requests(a: GroupSlot, b: GroupSlot) {
        if (a === this.slot) return true
        const latest = this.members[a].latest!
        return !!(latest.flags & (1 << b)) && latest.generations[b] === this.generationAt(b)
    }

    private updateAdmission(poses: DriveSample[]) {
        if (this.protectionSteps === 0 && !this.stopped && this.entryClear(poses)) this.protectionSteps = undefined
        const moving = this.protectionSteps === undefined && !this.stopped && this.time - this.drivingSince >= recoveryMs
            && this.time - this.movedAt < idleMs
        let ready = moving ? 1 << this.slot : 0
        for (const peer of this.peers) {
            const bit = 1 << peer.slot
            if (peer.fresh && peer.latest && (peer.latest.flags & bit)) ready |= bit
        }
        this.flags = moving ? ready : 0

        const coordinator = this.slot === this.host
        for (const pair of coordinator ? this.pairs : this.localPairs) {
            const { a, b, index } = pair
            const previous = this.grants[index]
            const bothReady = (ready & (1 << a)) && (ready & (1 << b))
            if (!bothReady && !previous) continue

            const active = this.active.has(index)
            let grant = bothReady ? this.grantFor(pair, poses, active) : 0
            const admitted = !!grant && (!coordinator || this.confirmed(pair, grant))
            if (active && !admitted) grant = 0
            if (previous === grant && active === admitted) continue

            if (a === this.slot || b === this.slot) {
                const other = a === this.slot ? b : a
                this.since[other] = admitted ? this.time : Infinity
            }
            this.grants[index] = grant
            if (admitted) this.active.add(index)
            else this.active.delete(index)
        }
    }

    private confirmed({ a, b, index }: GroupPair, grant: number) {
        return (a === this.slot || this.bots.has(a) || this.members[a].latest?.grants[index] === grant)
            && (b === this.slot || this.bots.has(b) || this.members[b].latest?.grants[index] === grant)
    }

    private grantFor(pair: GroupPair, poses: DriveSample[], active: boolean) {
        const { a, b, index } = pair
        if (this.bots.has(a) && this.bots.has(b)) return 0
        if (!this.requests(a, b) || !this.requests(b, a)) return 0

        const coordinator = this.host === this.slot
        const host = this.members[this.host]
        if (!coordinator && (!host.fresh || !host.latest?.grants[index]
            || host.latest.generations[a] !== this.generationAt(a)
            || host.latest.generations[b] !== this.generationAt(b))) return 0

        const previous = this.grants[index]
        const grant = coordinator ? previous || this.groupStep : host.latest!.grants[index]
        if ((!active || grant !== previous) && !separated(poses[a], poses[b])) return 0
        return grant
    }

    private advanceTimeIfAlone(time: number) {
        if (this.peers.some(peer => peer.connected)) return false
        this.time = time
        return true
    }

    step(step: number, dueMs: number, brake: number, driving = true) {
        if (this.stopped) return
        if (driving && this.protectionSteps) this.protectionSteps--
        if (this.advanceTimeIfAlone(dueMs)) {
            if (this.protectionSteps === 0 && this.slot === this.host) this.protectionSteps = undefined
            this.slipstream?.step(dt, true)
            return
        }
        this.groupStep = Math.max(step, this.groupStep + 1)
        const own = this.sampler.capture(this.car, dueMs, brake)
        if (driving) {
            this.drivingSince = Math.min(dueMs, this.drivingSince)
            if (own.speed > .25) this.movedAt = dueMs
        }
        this.updateGroup(own, step * wakeHz % stepsPerSecond < wakeHz)
        this.slipstream?.step(dt)
        this.publishStart ??= step
        if ((step - this.publishStart) * publishHz % stepsPerSecond < publishHz) {
            this.sendSnapshot(this.sampler.capture(this.car, dueMs, brake))
        }
    }

    serveGuests(now: number) {
        if (!this.stopped || this.slot !== this.host || now < this.nextService) return
        if (this.advanceTimeIfAlone(now)) return

        if (now - this.nextService >= publishMs) this.nextService = now
        this.nextService += publishMs
        const own = this.sampler.capture(this.car, now, 0)
        own.vx = own.vz = own.yawRate = own.elevation.vy = own.speed = 0
        if (this.active.size) {
            const start = Math.max(this.time, now - 2 * publishMs)
            for (let ms = start + stepMs; ms < now; ms += stepMs) {
                this.updateGroup({ ...own, ms })
            }
        }
        this.updateGroup(own, true)
        this.groupStep++
        this.sendSnapshot(own)
    }

    private updateGroup(own: DriveSample, sampleWake = false) {
        this.time = own.ms
        const poses = this.members.map(() => own)
        for (const peer of this.peers) {
            if (!peer.connected) continue
            const pose = peer.predict(own.ms, this.batch)
            if (!pose) continue
            poses[peer.slot] = pose
        }

        this.updateAdmission(poses)
        if (sampleWake && this.slipstream) {
            this.slipstream.sample(this.slot, poses, this.active)
            for (const [slot, bot] of this.bots) bot.slipstream.sample(slot, poses, this.active)
        }
        if (!this.stopped) {
            for (const peer of this.peers) {
                const pose = poses[peer.slot]
                if (pose !== own) peer.show(own, pose, this.canContact(peer))
            }
        }
        if (this.host === this.slot) this.resolve(poses)
    }

    private sendSnapshot(own: DriveSample) {
        const generations = this.members.map(peer => this.generationAt(peer.slot))
        if (this.batch) this.flush(this.batch)
        const snapshot: GroupSnapshot = {
            ...state(own), sequence: ++this.sequence, occupant: 0, epoch: this.epoch, hz: publishHz, forwarded: false,
            slot: this.slot, host: this.host, generation: this.generation, generations,
            step: this.groupStep, flags: this.flags, grants: this.grants.slice(), decision: this.decision,
            steer: own.steering, brake: own.brake > 0, paused: this.stopped,
            wheelMotion: this.stopped ? 0 : encodeWheelMotion(this.car.wheels, own),
        }
        const bots = this.bots.size ? this.stepBots(snapshot) : undefined
        this.emit({ type: 'groupSnapshot', snapshot, bots })
    }

    private stepBots(host: GroupSnapshot) {
        const frames: BotFrame[] = []
        if (!this.stopped || host.time - this.botTime > freshMs) this.botTime = host.time - publishMs
        const steps = Math.max(1, Math.round((host.time - this.botTime) / publishMs))
        this.botTime += steps * publishMs

        for (const [slot, drive] of this.bots) {
            let lap: BotFrame['lap']
            for (let i = 0; i < steps; i++) lap = drive.step() ?? lap
            const pose = drive.pose(host.time)
            const generation = host.generation + drive.resets
            host.generations[slot] = generation
            const snapshot: GroupSnapshot = {
                ...host, ...state(pose), slot, generation, paused: false,
                steer: pose.steering, brake: pose.brake > 0, wheelMotion: drive.wheelMotion,
                flags: drive.ghost ? 0 : (1 << this.members.length) - 1,
            }
            this.receive(snapshot)
            frames.push({ snapshot, lap, saved: drive.save() })
        }
        return frames
    }

    private resolve(poses: DriveSample[]) {
        if (!this.active.size) {
            this.solver?.reset()
            return
        }
        this.solver ??= new GroupContacts(this.members.length)
        const hit = this.solver.resolve(poses, this.active)
        if (!hit) return

        this.batch ??= new ContactBatch(this.time, this.members.map(peer => this.generationAt(peer.slot)),
            this.grants.slice())
        this.batch.append(hit, this.time)
        let involved = false
        for (const { index, started } of hit.contacts) {
            const { a, b } = pairs[index]
            if (a !== this.slot && b !== this.slot) continue
            involved = true
            if (started) this.members[a === this.slot ? b : a].contacts++
        }
        if (involved) correct(this.car, { ...hit.changes[this.slot], yaw: 0 })
        for (const [slot, drive] of this.bots) {
            const change = hit.changes[slot]
            if (change.vx || change.vz || change.spin || change.x || change.z) drive.impact(change)
        }
    }

    private flush(batch: ContactBatch) {
        this.batch = undefined
        this.decision++
        for (const peer of this.peers) {
            if (this.bots.has(peer.slot) || batch.generations[peer.slot] !== peer.latest?.generation) continue
            const event = batch.decision(this.slot, peer.slot, this.decision)
            if (!event) continue
            peer.pending.push(event)
            this.emit({ type: 'groupEvent', event, epoch: this.epoch })
        }
    }

    private canContact(peer: GroupPeer) {
        return this.active.has(pairIndex(this.slot, peer.slot))
    }

    display(measureGaps = true): GroupDisplay {
        const own = measureGaps ? this.sampler.capture(this.car, this.time, 0) : undefined
        return {
            host: this.host, protected: this.protectionSteps !== undefined,
            opponents: this.peers.map(peer => peer.display(this.time, this.canContact(peer), own, this.car.barriers)),
        }
    }
}
