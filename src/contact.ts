import { Vector3, type Quaternion } from 'three'
import { coupe, gravity, hubs, mountHeight, sprungCenter, staticLoad } from './coupe'
import { addScaled, Constraint, dot, Inertia } from './inertia'
import { ContactPatch, type SurfaceFriction, type SurfaceHeight } from './patch'
import { Traction } from './traction'
import { wheelInertia } from './powertrain'

export function steeringAngle(command: number, index: number) {
    if (index >= 2) return 0
    const tangent = Math.tan(command * 35 * Math.PI / 180)
    return Math.atan(tangent / (1 + hubs[index][0] * tangent / coupe.wheelbase))
}

export class Wheel {
    readonly index: number
    readonly patch: ContactPatch
    readonly traction: Traction[]
    readonly arm = new Vector3()
    readonly mount = new Vector3()
    readonly preload: number
    readonly restLength: number
    private readonly normal = new Constraint()
    readonly forward = new Constraint()
    readonly left = new Constraint()
    readonly stop = new Constraint()
    private readonly localNormal = new Vector3()
    private readonly forwardAxis = new Vector3()
    private readonly leftAxis = new Vector3()
    private readonly twist = new Constraint()
    private impulseLimit = 0
    private brakeImpulse = 0
    private brakeCapacity = 0
    travel = 0
    speed = 0
    steer = 0
    steeringRate = 0
    omega = 0
    spin = 0
    spring = 0
    damper = 0
    stopForce = 0
    deflection = 0
    load = 0
    appliedLoad = 0
    rollingTorque = 0
    fx = 0
    fy = 0
    patchMoment = 0
    brakeTorque = 0
    driveTorque = 0
    slipRatio = 0
    slipAngle = 0
    rollingRadius: number = coupe.radius

    get utilization() {
        if (!this.impulseLimit || !this.load) return 0
        let used = 0
        for (const part of this.traction) used += Math.hypot(part.impulseX, part.impulseY)
        return used / this.impulseLimit
    }

    constructor(index: number, frictionAt?: SurfaceFriction, heightAt?: SurfaceHeight) {
        this.patch = new ContactPatch(frictionAt, heightAt)
        this.traction = this.patch.samples.map(sample => new Traction(sample))
        this.index = index
        this.preload = staticLoad(index < 2) - coupe.wheelMass * gravity
        this.restLength = mountHeight - hubs[index][1]
        this.stop.row[6 + index] = 1
    }

    locate(center: Vector3,
        orientation: Quaternion,
        up: Vector3,
        inverse: Quaternion,
        velocity: Float64Array) {
        const [x, y, z] = hubs[this.index]
        this.arm.set(x - sprungCenter[0], y + this.travel - sprungCenter[1], z - sprungCenter[2])
        const length = this.restLength - this.travel
        this.mount.copy(this.arm)
        this.mount.y += length
        this.mount.applyQuaternion(orientation).add(center)
        this.patch.update(this.mount, orientation, up, this.arm, length, this.restLength,
            this.steer, this.steeringRate, velocity, this.index)
        this.deflection = this.patch.samples[4].deflection
        this.rollingRadius = coupe.radius - this.deflection
        this.load = this.patch.load
        if (this.load === 0) {
            this.fx = this.fy = this.patchMoment = 0
            this.slipRatio = this.slipAngle = 0
            return
        }
        const localNormal = this.localNormal.copy(this.patch.normal).applyQuaternion(inverse)
        this.forwardAxis.set(-Math.sin(this.steer), 0, -Math.cos(this.steer))
        this.forwardAxis.addScaledVector(localNormal, -localNormal.dot(this.forwardAxis)).normalize()
        this.forward.setPoint(this.patch.arm, this.forwardAxis, this.index)
        this.leftAxis.crossVectors(localNormal, this.forwardAxis)
        this.left.setPoint(this.patch.arm, this.leftAxis, this.index)
        localNormal.toArray(this.twist.row, 3)
    }

    measureSuspension() {
        const tune = this.index < 2 ? coupe.front : coupe.rear
        this.spring = this.preload + tune.rate * this.travel
        this.damper = tune.damping * this.speed
        const compression = Math.max(0, this.travel - (coupe.bump - .02))
        const extension = Math.max(0, -this.travel - (coupe.droop - .02))
        this.stopForce = 12e6 * (compression ** 2 - extension ** 2)
    }

    addForces(force: Float64Array, inverse: Quaternion) {
        force[6 + this.index] -= this.spring + this.damper + this.stopForce
        if (!this.load) return
        if (!this.patch.hasSlope) {
            this.normal.setPoint(this.patch.arm, this.localNormal, this.index)
            addScaled(force, this.normal.row, this.load)
            return
        }
        for (const part of this.patch.samples) {
            if (!part.load) continue
            this.localNormal.copy(part.ray.normal).applyQuaternion(inverse)
            this.normal.setPoint(part.arm, this.localNormal, this.index)
            addScaled(force, this.normal.row, part.load)
        }
    }

    prepare(matrix: Inertia, velocity: Float64Array, dt: number, brake: number, rollingResistance: number) {
        this.brakeCapacity = brake * dt
        this.brakeImpulse = 0
        this.stop.prepare(matrix)
        this.driveTorque = 0
        this.appliedLoad = this.load
        this.rollingTorque = 0
        this.fx = this.fy = this.patchMoment = this.slipAngle = this.slipRatio = 0
        this.impulseLimit = 0
        if (!this.load) {
            for (const part of this.traction) part.reset()
            return
        }

        this.forward.prepare(matrix)
        this.left.prepare(matrix)
        this.twist.prepare(matrix)
        const vx = dot(this.forward.row, velocity)
        const vy = dot(this.left.row, velocity)
        const yaw = dot(this.twist.row, velocity)
        const rim = this.omega * this.rollingRadius
        for (const part of this.traction) {
            part.prepare(this.patch, this.forwardAxis, this.leftAxis, vx, vy, yaw, this.steeringRate, rim, dt)
            this.slipRatio += part.weight * part.slipRatio
            this.slipAngle += part.weight * part.slipAngle
            this.impulseLimit += part.capacity * dt
        }
        const resistance = rollingResistance * this.load * this.rollingRadius * Math.tanh(rim / .15)
        this.rollingTorque = -Math.sign(resistance) * Math.min(Math.abs(resistance), Math.abs(this.omega) * wheelInertia / dt)
        this.omega += this.rollingTorque * dt / wheelInertia
    }

    solve(velocity: Float64Array, dt: number) {
        const i = 6 + this.index
        const freeSpeed = velocity[i] - this.stop.impulse * this.stop.inverseMass
        const targetSpeed = Math.max((-coupe.droop - this.travel) / dt,
            Math.min((coupe.bump - this.travel) / dt, freeSpeed))
        this.stop.apply(velocity, (targetSpeed - freeSpeed) / this.stop.inverseMass)

        if (this.impulseLimit > 0) this.solveTraction(velocity, dt)

        const target = this.brakeImpulse - wheelInertia * this.omega
        const brake = Math.max(-this.brakeCapacity, Math.min(this.brakeCapacity, target))
        this.omega += (brake - this.brakeImpulse) / wheelInertia
        this.brakeImpulse = brake
        this.brakeTorque = brake / dt
    }

    private solveTraction(velocity: Float64Array, dt: number) {
        const slip = dot(this.forward.row, velocity) - this.rollingRadius * this.omega
        const vy = dot(this.left.row, velocity)
        const yaw = dot(this.twist.row, velocity)
        const along = this.forward.inverseMass + this.rollingRadius ** 2 / wheelInertia
        let jx = 0
        let jy = 0
        let moment = 0
        for (const part of this.traction) {
            if (!part.capacity) continue
            part.solve(slip, vy, yaw, along, this.left.inverseMass)
            jx += part.impulseX
            jy += part.impulseY
            moment += part.x * part.impulseY - part.y * part.impulseX
        }
        this.omega -= (jx - this.forward.impulse) * this.rollingRadius / wheelInertia
        this.forward.apply(velocity, jx)
        this.left.apply(velocity, jy)
        this.twist.apply(velocity, moment)
        this.fx = jx / dt
        this.fy = jy / dt
        this.patchMoment = moment / dt
    }
}
