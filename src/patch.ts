import { Vector3, type Quaternion } from 'three'
import { coupe, halfPatchLength, halfPatchWidth, shoulderGap } from './coupe'

export type SurfaceFriction = (x: number, z: number) => number

export class AsphaltRay {
    readonly normal = new Vector3(0,1,0)
    readonly point = new Vector3()
    readonly material = 'asphalt'
    friction = 1
    distance = Infinity
    hit = false

    cast(origin: Vector3, up: Vector3, extent: number, frictionAt?: SurfaceFriction) {
        this.distance = up.y > 0.01 ? origin.y / up.y : Infinity
        this.hit = this.distance >= 0 && this.distance <= extent
        this.point.copy(origin).addScaledVector(up, this.hit ? -this.distance : -extent)
        if (frictionAt) this.friction = this.hit ? Math.max(0, frictionAt(this.point.x, this.point.z)) : 0
    }
}

function sample(index: number) {
    const row = Math.floor(index / 3) - 1
    const column = index % 3 - 1
    return {
        lateral: column * halfPatchWidth,
        longitudinal: row * halfPatchLength,
        radius: coupe.radius - (row === 0 ? 0 : shoulderGap),
        weight: (row === 0 ? .5 : .25) * (column === 0 ? .5 : .25),
        ray: new AsphaltRay(),
        arm: new Vector3(),
        offset: new Vector3(),
        deflection: 0,
        load: 0
    }
}

export class ContactPatch {
    readonly samples = Array.from({ length: 9 }, (_, i) => sample(i))
    readonly pressureCenter = new Vector3()
    readonly arm = new Vector3()
    private readonly frictionAt?: SurfaceFriction
    private readonly origin = new Vector3()
    private readonly pointVelocity = new Vector3()
    load = 0

    constructor(frictionAt?: SurfaceFriction) {
        this.frictionAt = frictionAt
    }

    update(mount: Vector3,
        orientation: Quaternion,
        up: Vector3,
        arm: Vector3,
        length: number,
        restLength: number,
        steer: number,
        steeringRate: number,
        velocity: Float64Array,
        index: number) {
        this.load = 0
        this.arm.set(0,0,0)
        this.pressureCenter.set(0,0,0)
        const c = Math.cos(steer)
        const s = Math.sin(steer)
        const angular = this.pointVelocity.fromArray(velocity, 3)
        for (const part of this.samples) {
            const offset = part.offset.set(c * part.lateral + s * part.longitudinal,
                0, c * part.longitudinal - s * part.lateral)
            this.origin.copy(offset).applyQuaternion(orientation).add(mount)
            part.ray.cast(this.origin, up, restLength + coupe.droop + part.radius, this.frictionAt)
            part.deflection = part.ray.hit ? Math.max(0, (length + part.radius - part.ray.distance) * up.y) : 0
            part.load = 0
            if (part.deflection <= 0) continue

            const r = part.arm.copy(arm).add(offset)
            r.y -= part.radius
            const v = this.origin.crossVectors(angular, r)
            v.x += velocity[0] + steeringRate * offset.z
            v.y += velocity[1] + velocity[6 + index]
            v.z += velocity[2] - steeringRate * offset.x
            const rate = -v.applyQuaternion(orientation).y
            const damping = coupe.tireDamping * Math.min(1, part.deflection / .003)
            part.load = part.weight * Math.max(0, coupe.tireRate * part.deflection + damping * rate)
            this.load += part.load
            r.y += part.deflection / up.y
            this.arm.addScaledVector(r, part.load)
            this.pressureCenter.addScaledVector(part.ray.point, part.load)
        }
        if (this.load > 0) {
            this.arm.divideScalar(this.load)
            this.pressureCenter.divideScalar(this.load)
        }
    }
}
