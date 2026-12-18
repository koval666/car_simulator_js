import { Vector3, type Quaternion } from 'three'
import { coupe, gravity, hubs, mountHeight, sprungCenter, staticLoad } from './coupe'
import { addScaled, Constraint, dot, Inertia } from './inertia'
import { ContactPatch } from './patch'
import { wheelInertia } from './powertrain'

export function steeringAngle(command: number, index: number) {
    if (index >= 2) return 0
    const tangent = Math.tan(command * 35 * Math.PI / 180)
    return Math.atan(tangent / (1 + hubs[index][0] * tangent / coupe.wheelbase))
}

export class Wheel {
    readonly index: number
    readonly patch = new ContactPatch()
    readonly friction = this.patch.samples[4].ray.friction
    readonly arm = new Vector3()
    readonly mount = new Vector3()
    readonly preload: number
    readonly restLength: number
    readonly normal = new Constraint()
    readonly forward = new Constraint()
    readonly left = new Constraint()
    readonly stop = new Constraint()
    private readonly axis = new Vector3()
    private longitudinalSoftness = 0
    private lateralSoftness = 0
    private brakeImpulse = 0
    private brakeCapacity = 0
    travel = 0
    speed = 0
    steer = 0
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
    brakeTorque = 0
    driveTorque = 0
    slipRatio = 0
    slipAngle = 0
    rollingRadius: number = coupe.radius

    get utilization() {
        if (this.appliedLoad <= 0 || this.load <= 0) return 0
        return Math.hypot(this.fx, this.fy) / (this.friction * this.appliedLoad)
    }

    constructor(index: number) {
        this.index = index
        this.preload = staticLoad(index < 2) - coupe.wheelMass * gravity
        this.restLength = mountHeight - hubs[index][1]
        this.stop.row[6 + index] = 1
    }

    locate(center: Vector3,
        orientation: Quaternion,
        up: Vector3,
        localNormal: Vector3,
        velocity: Float64Array) {
        const [x, y, z] = hubs[this.index]
        this.arm.set(x - sprungCenter[0], y + this.travel - sprungCenter[1], z - sprungCenter[2])
        const length = this.restLength - this.travel
        this.mount.copy(this.arm)
        this.mount.y += length
        this.mount.applyQuaternion(orientation).add(center)
        this.patch.update(this.mount, orientation, up, this.arm, length, this.restLength,
            this.steer, velocity, this.index)
        this.deflection = this.patch.samples[4].deflection
        this.rollingRadius = coupe.radius - this.deflection
        this.load = this.patch.load
        if (this.load === 0) {
            this.fx = this.fy = 0
            this.slipRatio = this.slipAngle = 0
            return
        }
        this.normal.setPoint(this.patch.arm, localNormal, this.index)
        this.axis.set(-Math.sin(this.steer), 0, -Math.cos(this.steer))
        this.axis.addScaledVector(localNormal, -localNormal.dot(this.axis)).normalize()
        this.forward.setPoint(this.patch.arm, this.axis, this.index)
        this.axis.crossVectors(localNormal, this.axis)
        this.left.setPoint(this.patch.arm, this.axis, this.index)
    }

    measureSuspension() {
        const tune = this.index < 2 ? coupe.front : coupe.rear
        this.spring = this.preload + tune.rate * this.travel
        this.damper = tune.damping * this.speed
        const compression = Math.max(0, this.travel - (coupe.bump - .02))
        const extension = Math.max(0, -this.travel - (coupe.droop - .02))
        this.stopForce = 12e6 * (compression ** 2 - extension ** 2)
    }

    addForces(force: Float64Array) {
        force[6 + this.index] -= this.spring + this.damper + this.stopForce
        addScaled(force, this.normal.row, this.load)
    }

    prepare(matrix: Inertia, velocity: Float64Array, dt: number, brake: number, rollingResistance: number) {
        this.brakeCapacity = brake * dt
        this.brakeImpulse = 0
        this.stop.prepare(matrix)
        this.driveTorque = 0
        this.appliedLoad = this.load
        this.rollingTorque = 0
        this.fx = this.fy = this.slipAngle = this.slipRatio = 0
        if (this.load === 0) return

        this.forward.prepare(matrix)
        this.left.prepare(matrix)
        const vx = dot(this.forward.row, velocity)
        const vy = dot(this.left.row, velocity)
        const rim = this.omega * this.rollingRadius
        const speed = Math.max(Math.abs(vx), Math.abs(rim))
        const scale = Math.max(.1, speed)
        this.slipRatio = (rim - vx) / scale
        this.slipAngle = Math.atan2(vy, Math.max(.1, Math.abs(vx)))
        const stiffnessX = 70000
        const stiffnessY = 55000
        const demand = Math.hypot(stiffnessX * this.slipRatio, stiffnessY * this.slipAngle)
        const ratio = demand / (this.load * this.friction)
        const saturation = ratio > 1e-6 ? ratio / Math.tanh(ratio) : 1
        const blend = Math.min(1, Math.max(speed, Math.abs(vy)) / 1.5)
        const softness = saturation * blend * blend * (3 - 2 * blend) / dt
        this.longitudinalSoftness = softness * scale / stiffnessX
        const angleScale = Math.abs(vy) > 1e-8 ? vy / this.slipAngle : Math.max(.1, Math.abs(vx))
        this.lateralSoftness = softness * angleScale / stiffnessY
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

        if (this.load > 0) {
            const x = this.forward
            const y = this.left
            const slip = dot(x.row, velocity) - this.rollingRadius * this.omega
            const along = x.inverseMass + this.rollingRadius ** 2 / wheelInertia
            const jx = (along * x.impulse - slip) / (along + this.longitudinalSoftness)
            const jy = (y.inverseMass * y.impulse - dot(y.row, velocity)) / (y.inverseMass + this.lateralSoftness)
            const limit = this.load * this.friction * dt
            const scale = limit / Math.max(limit, Math.hypot(jx, jy))
            this.omega -= (jx * scale - x.impulse) * this.rollingRadius / wheelInertia
            x.apply(velocity, jx * scale)
            y.apply(velocity, jy * scale)
            this.fx = x.impulse / dt
            this.fy = y.impulse / dt
        }

        const target = this.brakeImpulse - wheelInertia * this.omega
        const brake = Math.max(-this.brakeCapacity, Math.min(this.brakeCapacity, target))
        this.omega += (brake - this.brakeImpulse) / wheelInertia
        this.brakeImpulse = brake
        this.brakeTorque = brake / dt
    }
}
