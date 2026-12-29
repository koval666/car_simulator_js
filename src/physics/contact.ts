import { Vector3, type Quaternion } from 'three'
import { coupe, hubs, mountHeight, sprungCenter, vehicleProfile, wheelAxles } from '../vehicle/coupe'
import { createHubPose, sampleHub } from '../vehicle/kinematics'
import { addScaled, applyContact, Constraint, dot, Inertia } from './inertia'
import type { SurfaceFriction, Surface } from '../world/surface'
import { ContactPatch } from './tires/patch'
import { WheelBrake } from './brakes'
import { Tire } from './tires/tire'
import { type ContactWork, longitudinalSlipRatio, PatchImpulse, Traction } from './tires/traction'

const gravelResistance = .25
const gravelTransitionSpeed = 3

function resetWork(work: ContactWork) {
    work.slip = work.longitudinal = work.curbSlip = work.curbShare = 0
    work.grassShare = work.gravelShare = work.looseSlip = 0
}

export function centerSteeringAngle(command: number) {
    return command * vehicleProfile.steering.centerAngle * Math.PI / 180
}

const referenceHub = createHubPose()

export function steeringAngle(command: number, index: number, travel = 0) {
    const axle = wheelAxles[index]
    if (axle.kinematics) {
        sampleHub(referenceHub, axle.kinematics, axle.bump, axle.droop, travel, command, index % 2 === 1)
        return referenceHub.steer
    }
    if (index >= 2) return 0
    const tangent = Math.tan(centerSteeringAngle(command))
    return Math.atan(tangent / (1 + hubs[index][0] * tangent / coupe.wheelbase))
}

export class Wheel {
    readonly index: number
    readonly brake: WheelBrake
    readonly tire: Tire
    readonly patch: ContactPatch
    readonly traction: Traction[]
    private readonly activeTraction: Traction[] = []
    private activeCount = 0
    private longitudinalInverseMass = NaN
    private readonly patchImpulse = new PatchImpulse()
    readonly arm = new Vector3()
    readonly axle: typeof wheelAxles[number]
    readonly hub = createHubPose()
    readonly travelAxis = new Vector3(0, 1, 0)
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
    private readonly gravelDrag = new Constraint()
    private readonly dragAxis = new Vector3()
    private gravelImpulseLimit = 0
    private gravelCapacity = 0
    private dragX = 0
    private dragY = 0
    private trail = 0
    private impulseLimit = 0
    private brakeImpulse = 0
    private brakeCapacity = 0
    private minTravelSpeed = 0
    private maxTravelSpeed = 0
    travel = 0
    speed = 0
    steer = 0
    steeringRate = 0
    omega = 0
    spin = 0
    camber = 0
    antiRoll = 0
    spring = 0
    damper = 0
    stopForce = 0
    deflection = 0
    load = 0
    appliedLoad = 0
    appliedSlope = false
    rollingTorque = 0
    fx = 0
    fy = 0
    patchMoment = 0
    brakeTorque = 0
    driveTorque = 0
    slipRatio = 0
    slipAngle = 0
    rollingRadius: number

    contactSpeed = 0
    rimSpeed = 0
    rollingWork = 0
    // До обнуления задаём дробное представление полей, иначе V8 меняет его при первом съезде с асфальта.
    readonly work = {
        slip: NaN, longitudinal: NaN, curbSlip: NaN, curbShare: NaN,
        grassShare: NaN, gravelShare: NaN, looseSlip: NaN
    }

    get solvedSlipRatio() {
        if (!this.load || !this.appliedLoad) return 0
        return longitudinalSlipRatio(this.rimSpeed, this.contactSpeed)
    }

    get utilization() {
        return this.load ? this.appliedUtilization : 0
    }

    get appliedUtilization() {
        if (!this.impulseLimit) return 0
        let used = 0
        for (const part of this.traction) used += Math.hypot(part.impulseX, part.impulseY * this.tire.lateralScale)
        return used / this.impulseLimit
    }

    constructor(index: number,
        frictionAt?: SurfaceFriction,
        surface?: Surface,
        coldPressure?: number) {
        resetWork(this.work)
        this.brake = new WheelBrake(index < 2)
        this.tire = new Tire(wheelAxles[index], coldPressure)
        this.patch = new ContactPatch(wheelAxles[index], frictionAt, surface)
        this.traction = this.patch.samples.map(sample => new Traction(sample))
        this.index = index
        this.axle = wheelAxles[index]
        this.rollingRadius = this.axle.tire.radius
        this.preload = this.axle.preload
        this.restLength = mountHeight - hubs[index][1]
        this.stop.row[6 + index] = 1
    }

    orient(command: number, dt: number) {
        const { kinematics, bump, droop } = this.axle
        if (!kinematics) {
            if (dt) {
                const angle = steeringAngle(command, this.index)
                this.steeringRate = (angle - this.steer) / dt
                this.steer = angle
            }
            return
        }

        const { offsetX, offsetZ } = this.hub
        sampleHub(this.hub, kinematics, bump, droop, this.travel, command, this.index % 2 === 1)
        this.travelAxis.set(this.hub.slopeX, 1, this.hub.slopeZ)
        if (dt) {
            this.steeringRate = (this.hub.steer - this.steer) / dt + this.hub.steerSlope * this.speed
            this.patch.rackVelocity.set((this.hub.offsetX - offsetX) / dt, 0, (this.hub.offsetZ - offsetZ) / dt)
        }
        this.steer = this.hub.steer
        this.camber = this.hub.camber
    }

    locate(center: Vector3,
        orientation: Quaternion,
        up: Vector3,
        inverse: Quaternion,
        velocity: Float64Array) {
        const [x, y, z] = hubs[this.index]
        this.arm.set(x + this.hub.offsetX - sprungCenter[0], y + this.travel - sprungCenter[1],
            z + this.hub.offsetZ - sprungCenter[2])
        const length = this.restLength - this.travel
        this.mount.copy(this.arm)
        this.mount.y += length
        this.mount.applyQuaternion(orientation).add(center)
        this.patch.update(this.mount, orientation, up, this.arm, length, this.restLength,
            this.steer, this.steeringRate, velocity, this.index, this.camber, this.travelAxis, this.tire.rate)
        this.deflection = this.patch.samples[4].deflection
        this.rollingRadius = this.axle.tire.radius - this.deflection
        this.load = this.patch.load
        if (this.load === 0) {
            this.fx = this.fy = this.patchMoment = 0
            this.slipRatio = this.slipAngle = 0
            return
        }
        const localNormal = this.localNormal.copy(this.patch.normal).applyQuaternion(inverse)
        this.forwardAxis.set(-Math.sin(this.steer), 0, -Math.cos(this.steer))
        this.forwardAxis.addScaledVector(localNormal, -localNormal.dot(this.forwardAxis)).normalize()
        this.forward.setPoint(this.patch.arm, this.forwardAxis, this.index, this.travelAxis)
        this.leftAxis.crossVectors(localNormal, this.forwardAxis)
        this.left.setPoint(this.patch.arm, this.leftAxis, this.index, this.travelAxis)
        localNormal.toArray(this.twist.row, 3)
    }

    finishStep(velocity: Float64Array, speed: number, dt: number) {
        this.brakeTorque = this.brakeImpulse / dt
        this.brake.finishStep(this.brakeTorque, this.omega, speed, dt)
        if (this.impulseLimit > 0) {
            this.fx = this.forward.impulse / dt
            this.fy = this.left.impulse / dt
            this.patchMoment = this.twist.impulse / dt
        }

        const work = this.work
        resetWork(work)
        this.contactSpeed = this.appliedLoad ? dot(this.forward.row, velocity) : 0
        this.rimSpeed = this.rollingRadius * this.omega
        if (this.appliedLoad) {
            const slip = this.contactSpeed - this.rimSpeed
            const vy = dot(this.left.row, velocity)
            const yaw = dot(this.twist.row, velocity)
            for (const part of this.traction) part.accumulateWork(work, slip, vy, yaw)
        }
        this.rollingWork = Math.max(0, -this.rollingTorque * this.omega * dt)
        this.tire.update(work.slip, this.rollingWork, speed, dt, this.appliedLoad > 0)
    }

    addForces(force: Float64Array, inverse: Quaternion) {
        force[6 + this.index] -= this.spring + this.damper + this.stopForce + this.antiRoll
        if (!this.load) return
        if (!this.patch.hasSlope) {
            this.normal.setPoint(this.patch.arm, this.localNormal, this.index, this.travelAxis)
            addScaled(force, this.normal.row, this.load)
            return
        }
        for (const part of this.patch.samples) {
            if (!part.load) continue
            this.localNormal.copy(part.ray.normal).applyQuaternion(inverse)
            this.normal.setPoint(part.arm, this.localNormal, this.index, this.travelAxis)
            addScaled(force, this.normal.row, part.load)
        }
    }

    prepare(matrix: Inertia, velocity: Float64Array, dt: number, brake: number, rollingResistance?: number) {
        this.brakeCapacity = brake * dt
        this.brakeImpulse = 0
        this.minTravelSpeed = (-this.axle.droop - this.travel) / dt
        this.maxTravelSpeed = (this.axle.bump - this.travel) / dt
        this.stop.prepare(matrix)
        this.driveTorque = 0
        this.appliedLoad = this.load
        this.appliedSlope = this.patch.hasSlope
        this.rollingTorque = 0
        this.fx = this.fy = this.patchMoment = this.slipAngle = this.slipRatio = 0
        this.impulseLimit = 0
        this.gravelImpulseLimit = 0
        this.activeCount = 0
        if (!this.load) {
            for (const part of this.traction) part.reset()
            return
        }

        const previousX = this.forward.impulse
        const previousY = this.left.impulse
        this.forward.prepare(matrix)
        this.left.prepare(matrix)
        this.twist.prepare(matrix)
        this.longitudinalInverseMass = this.forward.inverseMass + this.rollingRadius ** 2 / this.axle.tire.inertia
        const vx = dot(this.forward.row, velocity)
        const vy = dot(this.left.row, velocity)
        if (this.patch.gravelLoad > 0) this.prepareGravelDrag(matrix, vx, vy, dt)
        const yaw = dot(this.twist.row, velocity)
        const rim = this.omega * this.rollingRadius
        const rollingMoment = this.tire.prepare(this.load, this.camber, vx, vy, this.omega, this.rollingRadius)
        this.trail = 0
        for (const part of this.traction) {
            part.prepare(this.patch, this.tire, this.forwardAxis, this.leftAxis, vx, vy, yaw,
                this.steeringRate, this.camber, rim, dt, previousX, previousY)
            if (part.capacity) {
                part.prepareSolver(this.longitudinalInverseMass, this.left.inverseMass)
                this.activeTraction[this.activeCount++] = part
            }
            this.trail += Math.abs(part.x) * part.weight
            this.slipRatio += part.weight * part.slipRatio
            this.slipAngle += part.weight * part.slipAngle
            this.impulseLimit += part.capacity * dt
        }

        const rolling = Math.tanh(rim / .15)
        this.trail *= this.tire.trailScale * rolling
        const resistance = (rollingResistance === undefined
            ? rollingMoment : rollingResistance * this.load * this.rollingRadius) * rolling
        this.rollingTorque = -Math.sign(resistance) * Math.min(Math.abs(resistance), Math.abs(this.omega) * this.axle.tire.inertia / dt)
        this.omega += this.rollingTorque * dt / this.axle.tire.inertia
    }

    private prepareGravelDrag(matrix: Inertia, vx: number, vy: number, dt: number) {
        const speed = Math.hypot(vx, vy)
        if (!speed) return

        this.dragX = vx / speed
        this.dragY = vy / speed
        this.dragAxis.copy(this.forwardAxis).multiplyScalar(this.dragX).addScaledVector(this.leftAxis, this.dragY)
        this.gravelDrag.setPoint(this.patch.arm, this.dragAxis, this.index, this.travelAxis)
        this.gravelDrag.prepare(matrix)
        this.gravelImpulseLimit = gravelResistance * this.patch.gravelLoad * Math.tanh(speed / gravelTransitionSpeed) * dt
        this.gravelCapacity = 0
        for (const part of this.patch.samples) {
            if (part.ray.material === 'gravel') this.gravelCapacity += part.ray.friction * part.load * dt
        }
    }

    private solveGravelDrag(velocity: Float64Array) {
        let jx = this.forward.impulse
        let jy = this.left.impulse
        if (this.patch.gravelLoad < this.load) {
            for (let i = 0; i < this.traction.length; i++) {
                if (this.patch.samples[i].ray.material === 'gravel') continue
                jx -= this.traction[i].impulseX
                jy -= this.traction[i].impulseY
            }
        }
        const along = jx * this.dragX + jy * this.dragY
        const across = jy * this.dragX - jx * this.dragY
        const available = Math.sqrt(Math.max(0, this.gravelCapacity ** 2 - across ** 2)) + along
        const limit = Math.max(0, Math.min(this.gravelImpulseLimit, available))
        const drag = this.gravelDrag
        const stopImpulse = drag.impulse - dot(drag.row, velocity) / drag.inverseMass
        drag.apply(velocity, Math.max(-limit, Math.min(0, stopImpulse)))
    }

    solve(velocity: Float64Array) {
        const i = 6 + this.index
        const freeSpeed = velocity[i] - this.stop.impulse * this.stop.inverseMass
        const targetSpeed = Math.max(this.minTravelSpeed, Math.min(this.maxTravelSpeed, freeSpeed))
        this.stop.apply(velocity, (targetSpeed - freeSpeed) / this.stop.inverseMass)

        if (this.impulseLimit > 0) this.solveTraction(velocity)
        if (this.gravelImpulseLimit > 0) this.solveGravelDrag(velocity)

        const target = this.brakeImpulse - this.axle.tire.inertia * this.omega
        const brake = Math.max(-this.brakeCapacity, Math.min(this.brakeCapacity, target))
        this.omega += (brake - this.brakeImpulse) / this.axle.tire.inertia
        this.brakeImpulse = brake
    }

    private solveTraction(velocity: Float64Array) {
        const forward = this.forward
        const left = this.left
        const twist = this.twist
        const slip = dot(forward.row, velocity) - this.rollingRadius * this.omega
        const vy = dot(left.row, velocity)
        const yaw = dot(twist.row, velocity)
        const result = this.patchImpulse
        Traction.solvePatch(this.activeTraction, this.activeCount, slip, vy, yaw, this.longitudinalInverseMass,
            left.inverseMass, forward.impulse, left.impulse, this.trail, result)

        this.omega -= (result.x - forward.impulse) * this.rollingRadius / this.axle.tire.inertia
        applyContact(velocity, forward, left, twist, result.x, result.y, result.moment)
    }
}
