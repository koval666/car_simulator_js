import { defaultSetup, type VehicleSetup } from '../vehicle/setup'
import { measureSuspension } from './suspension'
import { addAirDrag, WingForces } from './aerodynamics'
import { SlipControl } from '../assists/slipControl'
import { type BarrierContacts, GroundContacts } from './collision'
import type { Surface, SurfaceFriction } from '../world/surface'
import { Quaternion, Vector3 } from 'three'
import { Wheel } from './contact'
import { captureSteeringTorque } from './steeringTorque'
import { coupe, gravity, hubs, sprungCenter, sprungInertia, sprungInertiaYZ, vehicleProfile, wheelAxles } from '../vehicle/coupe'
import { addScaled, Constraint, Inertia } from './inertia'
import { Powertrain, type DriveInput } from './powertrain'

export type Command = DriveInput & { steering: number }
const neutral: Command = { steering: 0, gear: 0, clutch: 1, throttle: 0, brake: 0, handbrake: 0 }

class WheelSpin {
    private readonly axis = new Vector3()
    private readonly reaction = new Constraint()
    private absoluteSpeed = 0
    private relativeSpeed = 0
    private bodySpeed = 0

    private orient(wheel: Wheel) {
        const c = Math.cos(wheel.camber)
        this.axis.set(-Math.cos(wheel.steer) * c, Math.sin(wheel.camber), Math.sin(wheel.steer) * c)
    }

    capture(wheel: Wheel, angular: Vector3) {
        this.orient(wheel)
        this.absoluteSpeed = wheel.omega + this.axis.dot(angular)
    }

    addMomentum(wheel: Wheel, momentum: Vector3, torque: Vector3, dt: number) {
        const { x, y, z } = this.axis
        this.orient(wheel)
        const spin = this.absoluteSpeed * wheel.axle.tire.inertia
        momentum.addScaledVector(this.axis, spin)
        torque.x += (x - this.axis.x) * spin / dt
        torque.y += (y - this.axis.y) * spin / dt
        torque.z += (z - this.axis.z) * spin / dt
    }

    private projection(velocity: Float64Array) {
        return this.axis.x * velocity[3] + this.axis.y * velocity[4] + this.axis.z * velocity[5]
    }

    prepare(wheel: Wheel, matrix: Inertia, velocity: Float64Array) {
        this.axis.toArray(this.reaction.row, 3)
        this.reaction.prepare(matrix)
        this.bodySpeed = this.projection(velocity)
        wheel.omega = this.absoluteSpeed - this.bodySpeed
    }

    beginIteration(wheel: Wheel) {
        this.relativeSpeed = wheel.omega
    }

    applyReaction(wheel: Wheel, velocity: Float64Array) {
        const impulse = (this.relativeSpeed - wheel.omega) * wheel.axle.tire.inertia
        if (impulse) addScaled(velocity, this.reaction.response, impulse)
    }

    updateSpeed(wheel: Wheel, velocity: Float64Array) {
        const speed = this.projection(velocity)
        wheel.omega += this.bodySpeed - speed
        this.bodySpeed = speed
    }
}

function tuneKartAxle(axle: Wheel['axle'],
    grip: number,
    camber: number,
    roll: number): Wheel['axle'] {
    if (grip === 1 && camber === 0 && roll === 1) return axle

    const { compound, kinematics } = axle
    const [left, right] = kinematics?.camberOffset ?? [0, 0]
    return {
        ...axle,
        antiRollRate: axle.antiRollRate * roll,
        compound: compound && { ...compound, gripY: compound.gripY * grip },
        kinematics: kinematics && { ...kinematics, camberOffset: [left + camber, right + camber] }
    }
}

export class Dynamics {
    readonly center = new Vector3().fromArray(sprungCenter)
    readonly orientation = new Quaternion()
    readonly linear = new Vector3()
    readonly angular = new Vector3()
    readonly wheels: Wheel[]
    steeringTorque?: ReturnType<typeof captureSteeringTorque>
    readonly drive = new Powertrain()
    private readonly slipControl = new SlipControl()
    private readonly ground: GroundContacts
    private readonly wings?: WingForces
    readonly barriers?: BarrierContacts
    private readonly inverse = new Quaternion()
    private readonly up = new Vector3()
    private readonly normal = new Vector3()
    private readonly velocity = new Float64Array(10)
    private readonly forces = new Float64Array(10)
    private readonly inertia = new Inertia()
    private readonly spins = wheelAxles.map(() => new WheelSpin())
    private readonly scratch = new Vector3()
    private readonly axis = new Vector3()
    private readonly rotation = new Quaternion()
    private reverseOrder = false
    private readonly rollingResistance?: number

    constructor(roll = 0,
        lift = 0,
        rollingResistance?: number,
        frictionAt?: SurfaceFriction,
        environment?: { surface: Surface, barriers?: BarrierContacts },
        readonly setup: VehicleSetup = defaultSetup,
        calculateSteeringTorque = true) {

        const surface = environment?.surface
        this.ground = new GroundContacts(surface)
        if (vehicleProfile.wings.length) this.wings = new WingForces(surface)
        this.barriers = environment?.barriers
        const rearPressure = setup.rearPressure ?? defaultSetup.rearPressure ??
            vehicleProfile.rear.tire.coldPressure + (setup.pressure - defaultSetup.pressure)
        const { kart } = setup
        const front = kart ? tuneKartAxle(coupe.front, kart.frontGrip, kart.frontCamber, kart.frontRoll) : coupe.front
        const rear = kart ? tuneKartAxle(coupe.rear, kart.rearGrip, kart.rearCamber, kart.rearRoll) : coupe.rear
        this.wheels = [front, front, rear, rear].map((axle, i) =>
            new Wheel(i, frictionAt, surface, i < 2 ? setup.pressure : rearPressure, axle, kart?.frontBias))
        this.setSteeringTorqueEnabled(calculateSteeringTorque)
        this.rollingResistance = rollingResistance
        this.orientation.setFromAxisAngle(this.axis.set(0,0,1), roll)
        this.center.y += lift
        if (roll) {
            this.ground.separate(this.center, this.orientation)
            for (const wheel of this.wheels) {
                const [x,y] = hubs[wheel.index]
                const travel = (y - this.center.y - x * Math.sin(roll)) / Math.cos(roll) - (y - sprungCenter[1])
                wheel.travel = Math.max(-wheel.axle.droop, Math.min(wheel.axle.bump, travel))
            }
        }
        this.refresh()
    }

    get absActive() { return this.slipControl.absActive }
    get tcActive() { return this.slipControl.tcActive }
    get roll() { return Math.atan2(this.normal.x, this.normal.y) }
    get speed() { return -this.velocity[2] }

    setSteeringTorqueEnabled(enabled: boolean) {
        this.steeringTorque = enabled ? captureSteeringTorque(this.wheels) : undefined
    }

    startRolling(x: number, z: number, yaw: number, speed: number) {
        this.center.x = x
        this.center.z = z
        this.orientation.setFromAxisAngle(this.axis.set(0,1,0), yaw)
        this.linear.set(0,0,-speed).applyQuaternion(this.orientation)
        this.refresh()
        for (const wheel of this.wheels) wheel.omega = speed / wheel.rollingRadius
    }

    private refresh(steering = 0, dt = 0) {
        this.inverse.copy(this.orientation).invert()
        this.normal.set(0,1,0).applyQuaternion(this.inverse)
        this.up.set(0,1,0).applyQuaternion(this.orientation)
        this.scratch.copy(this.linear).applyQuaternion(this.inverse).toArray(this.velocity)
        this.angular.toArray(this.velocity, 3)
        for (const w of this.wheels) this.velocity[6 + w.index] = w.speed
        measureSuspension(this.wheels)
        for (const w of this.wheels) {
            w.orient(steering, dt)
            w.locate(this.center, this.orientation, this.up, this.inverse, this.velocity)
        }
    }

    private predict(dt: number, input: Command, dragReduction: number, force?: Vector3, arm?: Vector3) {
        this.inertia.reset()
        this.forces.fill(0)
        const omega = this.angular
        const momentum = this.scratch.set(...sprungInertia).multiply(omega)
        if (sprungInertiaYZ) {
            momentum.y += sprungInertiaYZ * omega.z
            momentum.z += sprungInertiaYZ * omega.y
        }
        const torque = this.axis.set(0, 0, 0)
        for (const w of this.wheels) this.spins[w.index].addMomentum(w, momentum, torque, dt)
        torque.add(momentum.cross(omega))
        if (force) {
            force.toArray(this.forces)
            if (arm) torque.add(this.scratch.crossVectors(arm, force))
        }
        torque.toArray(this.forces, 3)
        addAirDrag(this.forces, this.velocity, coupe.dragArea, dragReduction)
        this.wings?.add(this.forces, this.velocity, this.center, this.orientation, input, dt, dragReduction)
        for (const w of this.wheels) {
            const bias = this.scratch.crossVectors(omega, w.arm)
            bias.addScaledVector(w.travelAxis, 2 * w.speed)
            if (w.axle.kinematics) bias.addScaledVector(w.patch.rackVelocity, 2)
            bias.crossVectors(omega, bias)
            this.inertia.addWheel(w.index, w.arm, w.travelAxis, bias, this.forces)
            w.addForces(this.forces, this.inverse)
        }
        this.inertia.factor()
        this.inertia.solve(this.forces, this.forces)
        this.scratch.fromArray(this.forces).addScaledVector(this.normal, -gravity).toArray(this.forces)
        addScaled(this.velocity, this.forces, dt)
    }

    private solveContacts(dt: number, input: Command) {
        for (const wheel of this.wheels) {
            this.spins[wheel.index].prepare(wheel, this.inertia, this.velocity)
            const brake = this.slipControl.serviceBrake(input, wheel.index)
            const limit = wheel.brake.prepareLimit(brake, input.handbrake)
            wheel.prepare(this.inertia, this.velocity, dt, limit, this.rollingResistance)
        }
        this.ground.prepare(this.center, this.orientation, this.inverse, this.inertia, dt)
        this.barriers?.prepare(this.center, this.orientation, this.inertia, this.velocity, dt)

        const normalPasses = 12
        let passes = normalPasses
        for (let iteration = 0; iteration < passes; iteration++) {
            for (let i = 0; i < 4; i++) this.spins[i].beginIteration(this.wheels[i])
            this.drive.solveClutch(this.wheels)
            for (let i = 0; i < 4; i++) {
                const index = iteration % 2 === 0 ? i : 3 - i
                this.wheels[this.reverseOrder ? index ^ 1 : index].solve(this.velocity)
            }
            this.drive.driveline.solveDifferentials(this.wheels, this.setup)
            this.barriers?.solve(this.velocity)
            this.ground.solve(this.velocity)
            for (let i = 0; i < 4; i++) this.spins[i].applyReaction(this.wheels[i], this.velocity)
            for (let i = 0; i < 4; i++) this.spins[i].updateSpeed(this.wheels[i], this.velocity)

            if (iteration + 1 === normalPasses && (this.barriers?.hasCandidates() || this.ground.hasNormalImpulse())) {
                passes = 24
            }
        }

        this.drive.driveline.finish(this.wheels)
        const speed = Math.hypot(this.velocity[0], this.velocity[2])
        for (const wheel of this.wheels) wheel.finishStep(this.velocity, speed, dt)
        this.reverseOrder = !this.reverseOrder
    }

    private integrate(dt: number) {
        this.linear.fromArray(this.velocity).applyQuaternion(this.orientation)
        this.center.addScaledVector(this.linear, dt)
        this.angular.fromArray(this.velocity, 3)
        const angle = this.angular.length() * dt
        if (angle > 0) {
            this.rotation.setFromAxisAngle(this.axis.copy(this.angular).normalize(), angle)
            this.orientation.multiply(this.rotation).normalize()
        }
        for (const wheel of this.wheels) {
            wheel.speed = this.velocity[6 + wheel.index]
            wheel.travel += wheel.speed * dt
            wheel.spin += wheel.omega * dt
        }
    }

    step(dt: number, input = neutral, dragReduction = 0, bodyForce?: Vector3, bodyArm?: Vector3) {
        for (const w of this.wheels) this.spins[w.index].capture(w, this.angular)
        this.refresh(input.steering, dt)
        const throttle = this.slipControl.update(input, this.setup, this.wheels, this.speed, dt)
        this.drive.begin(dt, input, this.speed, throttle, this.wheels)
        this.predict(dt, input, dragReduction, bodyForce, bodyArm)
        this.solveContacts(dt, input)
        if (this.steeringTorque) this.steeringTorque = captureSteeringTorque(this.wheels)
        this.integrate(dt)
        this.barriers?.separate(this.center)
        this.ground.separate(this.center, this.orientation)
        this.refresh(input.steering)
    }
}
