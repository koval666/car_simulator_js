import { Vector3 } from 'three'
import { Wheel } from '../src/physics/contact'
import { applyContact, dot } from '../src/physics/inertia'
import { AsphaltRay, type ContactPatch } from '../src/physics/tires/patch'
import { PatchImpulse, Traction } from '../src/physics/tires/traction'

const contacts = new WeakMap<Wheel, CombinedContact>()

class CombinedContact {
    private readonly center: ContactPatch['samples'][number]
    private readonly traction: [Traction]
    private readonly impulse = new PatchImpulse()
    private capacity = 0
    private centerX = 0
    private centerY = 0
    private extentX = 0
    private extentY = 0
    private twistX = 0
    private twistY = 0
    private memoryX = 0
    private memoryY = 0
    private responseX = 0
    private responseY = 0

    constructor(wheel: Wheel) {
        this.center = {
            ...wheel.patch.samples[0],
            arm: wheel.patch.arm,
            offset: new Vector3(),
            ray: new AsphaltRay()
        }
        this.traction = [new Traction(this.center)]
    }

    prepare(wheel: Wheel, velocity: Float64Array, rim: number, dt: number) {
        const contact = this.traction[0]
        if (!wheel['impulseLimit']) {
            contact.reset()
            this.twistX = this.twistY = 0
            return
        }

        const { patch, tire } = wheel
        const center = this.center
        center.load = patch.load
        center.offset.set(0, 0, 0)
        this.capacity = this.centerX = this.centerY = 0
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (let i = 0; i < wheel.traction.length; i++) {
            const part = wheel.traction[i]
            center.offset.addScaledVector(patch.samples[i].offset, part.weight)
            if (!part.capacity) continue

            this.capacity += part.capacity
            this.centerX += part.capacity * part.x
            this.centerY += part.capacity * part.y
            minX = Math.min(minX, part.x)
            minY = Math.min(minY, part.y)
            maxX = Math.max(maxX, part.x)
            maxY = Math.max(maxY, part.y)
        }
        this.centerX /= this.capacity
        this.centerY /= this.capacity
        this.extentX = Math.max(maxX - this.centerX, this.centerX - minX)
        this.extentY = Math.max(maxY - this.centerY, this.centerY - minY)
        center.ray.friction = this.capacity / (patch.load * tire.grip)

        const vx = dot(wheel.forward.row, velocity)
        const vy = dot(wheel.left.row, velocity)
        const yaw = dot(wheel['twist'].row, velocity)
        contact.prepare(patch, tire, wheel['forwardAxis'], wheel['leftAxis'], vx, vy, yaw,
            wheel.steeringRate, wheel.camber, rim, dt, contact.impulseX, contact.impulseY)
        contact.prepareSolver(wheel['longitudinalInverseMass'], wheel.left.inverseMass)

        const distance = dt * Math.max(.1, Math.abs(vx), Math.abs(rim))
        this.memoryX = this.twistX * tire.relaxationX / (tire.relaxationX + distance)
        this.memoryY = this.twistY * tire.relaxationY / (tire.relaxationY + distance)
        this.responseX = tire.stiffness * dt * dt * tire.stiffnessX / (tire.relaxationX + distance)
        this.responseY = tire.stiffness * dt * dt * tire.stiffnessY / (tire.relaxationY + distance)
    }

    private distributeImpulse(wheel: Wheel, yaw: number) {
        const { impulseX, impulseY } = this.traction[0]
        const rate = yaw + wheel.steeringRate * wheel['twist'].row[4]
        const twistX = this.memoryX + this.responseX * rate
        const twistY = this.memoryY + this.responseY * rate
        const demand = Math.hypot(this.extentY * twistX, this.extentX * twistY * wheel.tire.lateralScale)
        const available = Math.max(0, wheel['impulseLimit'] - Math.hypot(impulseX, impulseY * wheel.tire.lateralScale))
        const scale = demand ? Math.min(1, available / demand) : 0
        this.twistX = twistX * scale
        this.twistY = twistY * scale

        let moment = 0
        for (const part of wheel.traction) {
            if (!part.capacity) continue
            const share = part.capacity / this.capacity
            part.impulseX = share * (impulseX + (part.y - this.centerY) * this.twistX)
            part.impulseY = share * (impulseY - (part.x - this.centerX) * this.twistY)
            moment += part.momentImpulse(wheel['trail'])
        }
        return moment
    }

    solve(wheel: Wheel, velocity: Float64Array) {
        const { forward, left, rollingRadius } = wheel
        const wheelInertia = wheel.axle.tire.inertia
        const twist = wheel['twist']
        const slip = dot(forward.row, velocity) - rollingRadius * wheel.omega
        const vy = dot(left.row, velocity)
        const yaw = dot(twist.row, velocity)
        Traction.solvePatch(this.traction, 1, slip, vy, yaw, wheel['longitudinalInverseMass'],
            left.inverseMass, forward.impulse, left.impulse, wheel['trail'], this.impulse)
        const moment = this.distributeImpulse(wheel, yaw)

        const { impulseX, impulseY } = this.traction[0]
        wheel.omega -= (impulseX - forward.impulse) * rollingRadius / wheelInertia
        applyContact(velocity, forward, left, twist, impulseX, impulseY, moment)
    }
}

export function installCombinedContact() {
    const prepare = Wheel.prototype.prepare
    Wheel.prototype.prepare = function (matrix, velocity, dt, brake, rollingResistance) {
        let contact = contacts.get(this)
        if (!contact) {
            contact = new CombinedContact(this)
            contacts.set(this, contact)
        }
        const rim = this.omega * this.rollingRadius
        prepare.call(this, matrix, velocity, dt, brake, rollingResistance)
        contact.prepare(this, velocity, rim, dt)
    }

    Wheel.prototype['solveTraction'] = function (velocity) {
        contacts.get(this)!.solve(this, velocity)
    }
}
