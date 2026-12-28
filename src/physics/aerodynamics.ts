import { Vector3, type Quaternion } from 'three'
import { bodyPitch, massCenter, sprungCenter, vehicleProfile } from '../vehicle/coupe'
import { prepareCurve } from '../vehicle/curve'
import type { Surface } from '../world/surface'
import type { DriveInput } from './powertrain'

export const airDensity = 1.225

function dragFactor(speed: number, dragArea: number) {
    return 0.5 * airDensity * dragArea * speed
}

export function airDrag(speed: number, dragArea: number) {
    return dragFactor(speed, dragArea) * speed
}

export function addAirDrag(forces: Float64Array,
    velocity: Float64Array,
    dragArea: number,
    dragReduction: number) {

    const x = velocity[0], y = velocity[1], z = velocity[2]
    const speed = Math.sqrt(x * x + y * y + z * z)
    const scale = dragFactor(speed, dragArea) * (1 - dragReduction)
    forces[0] -= scale * x
    forces[1] -= scale * y
    forces[2] -= scale * z
}

const sinPitch = Math.sin(bodyPitch)
const cosPitch = Math.cos(bodyPitch)
const wings = vehicleProfile.wings.map(wing => ({
    arm: new Vector3().fromArray(wing.position).add(new Vector3().fromArray(massCenter)).sub(new Vector3().fromArray(sprungCenter)),
    angle: wing.angle,
    pressureArea: .5 * airDensity * wing.area,
    yawLiftGain: wing.yawLiftGain,
    drag: prepareCurve(wing.drag),
    lift: prepareCurve(wing.lift),
    heightDrag: wing.heightDrag && prepareCurve(wing.heightDrag),
    heightLift: wing.heightLift && prepareCurve(wing.heightLift),
    controllers: wing.controllers.map(controller => ({ ...controller, evaluate: prepareCurve(controller.curve) }))
}))

function controlledAngle(wing: typeof wings[number],
    values: number[],
    input: DriveInput,
    speed: number,
    dt: number) {
    let angle = wing.angle
    for (let i = 0; i < wing.controllers.length; i++) {
        const control = wing.controllers[i]
        const target = control.evaluate(control.input === 'speed' ? speed : input[control.input])
        const factor = control.filterTime ? -Math.expm1(-dt / control.filterTime) : 1
        values[i] += (target - values[i]) * factor
        angle = control.operation === 'add' ? angle + values[i] : angle * values[i]
        angle = Math.max(control.minAngle, Math.min(control.maxAngle, angle))
    }
    return angle
}

export class WingForces {
    private readonly controls = wings.map(wing => wing.controllers.map(() => 0))
    private readonly position = new Vector3()

    constructor(private readonly surface?: Surface) {}

    add(forces: Float64Array,
        velocity: Float64Array,
        center: Vector3,
        orientation: Quaternion,
        input: DriveInput,
        dt: number,
        dragReduction: number) {
        const speed = Math.hypot(velocity[0], velocity[2])
        for (let i = 0; i < wings.length; i++) {
            const wing = wings[i]
            const { arm } = wing
            const vx = velocity[0] + velocity[4] * arm.z - velocity[5] * arm.y
            const vertical = velocity[1] + velocity[5] * arm.x - velocity[3] * arm.z
            const longitudinal = velocity[2] + velocity[3] * arm.y - velocity[4] * arm.x
            const vy = vertical * cosPitch + longitudinal * sinPitch
            const vz = longitudinal * cosPitch - vertical * sinPitch
            const angle = controlledAngle(wing, this.controls[i], input, speed, dt)
            const flow = Math.hypot(vx, vy, vz)
            if (!flow) continue

            let clearance = 0
            if (wing.heightDrag || wing.heightLift) {
                const p = this.position.copy(arm).applyQuaternion(orientation).add(center)
                const ground = this.surface?.heightAt(p.x, p.z, p.y) ?? 0
                clearance = Math.max(0, p.y - ground)
            }
            const incidence = angle + Math.atan2(vy, Math.abs(vz)) * 180 / Math.PI
            const drag = wing.pressureArea * flow * Math.max(0, wing.drag(incidence))
                * (wing.heightDrag?.(clearance) ?? 1) * (1 - dragReduction)
            const yaw = Math.max(0, 1 + wing.yawLiftGain * Math.abs(vx) / flow)
            const lift = vz < 0 ? wing.pressureArea * Math.hypot(vy, vz) * wing.lift(incidence)
                * (wing.heightLift?.(clearance) ?? 1) * yaw : 0
            const fx = -drag * vx
            const bodyY = -drag * vy + lift * vz
            const bodyZ = -drag * vz - lift * vy
            const fy = bodyY * cosPitch - bodyZ * sinPitch
            const fz = bodyY * sinPitch + bodyZ * cosPitch
            forces[0] += fx
            forces[1] += fy
            forces[2] += fz
            forces[3] += arm.y * fz - arm.z * fy
            forces[4] += arm.z * fx - arm.x * fz
            forces[5] += arm.x * fy - arm.y * fx
        }
    }
}
