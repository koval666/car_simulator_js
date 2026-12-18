import { Vector3, type Quaternion } from 'three'
import { coupe, halfPatchLength, halfPatchWidth, shoulderGap } from './coupe'

export type SurfaceHeight = (x: number, z: number) => number
export type SurfaceFriction = (x: number, z: number) => number

export class AsphaltRay {
    readonly normal = new Vector3(0,1,0)
    readonly point = new Vector3()
    readonly material = 'asphalt'
    friction = 1
    distance = Infinity
    hit = false

    cast(origin: Vector3,
        up: Vector3,
        extent: number,
        frictionAt?: SurfaceFriction,
        heightAt?: SurfaceHeight) {
        this.distance = up.y > 0.01 ? origin.y / up.y : Infinity
        if (heightAt && up.y > 0.01) {
            for (let i = 0; i < 5; i++) {
                const h = heightAt(origin.x - up.x * this.distance, origin.z - up.z * this.distance)
                const next = (origin.y - h) / up.y
                const change = next - this.distance
                this.distance = next
                if (Math.abs(change) < 1e-6) break
            }
        }
        this.hit = this.distance >= 0 && this.distance <= extent
        this.point.copy(origin).addScaledVector(up, this.hit ? -this.distance : -extent)
        if (frictionAt) this.friction = this.hit ? Math.max(0, frictionAt(this.point.x, this.point.z)) : 0

        if (heightAt && this.hit) {
            const { x, z } = this.point
            const step = .005
            this.normal.set(heightAt(x - step, z) - heightAt(x + step, z),
                2 * step, heightAt(x, z - step) - heightAt(x, z + step)).normalize()
        } else {
            this.normal.set(0,1,0)
        }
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
    private readonly heightAt?: SurfaceHeight
    readonly normal = new Vector3()
    hasSlope = false
    private readonly origin = new Vector3()
    private readonly pointVelocity = new Vector3()
    load = 0

    constructor(frictionAt?: SurfaceFriction, heightAt?: SurfaceHeight) {
        this.heightAt = heightAt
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
        this.hasSlope = false
        this.normal.set(0,0,0)
        this.arm.set(0,0,0)
        this.pressureCenter.set(0,0,0)
        const c = Math.cos(steer)
        const s = Math.sin(steer)
        const angular = this.pointVelocity.fromArray(velocity, 3)
        for (const part of this.samples) {
            const offset = part.offset.set(c * part.lateral + s * part.longitudinal,
                0, c * part.longitudinal - s * part.lateral)
            this.origin.copy(offset).applyQuaternion(orientation).add(mount)
            part.ray.cast(this.origin, up, restLength + coupe.droop + part.radius, this.frictionAt, this.heightAt)
            const depth = length + part.radius - part.ray.distance
            const projection = up.dot(part.ray.normal)
            part.deflection = part.ray.hit ? Math.max(0, depth * projection) : 0
            part.load = 0
            if (part.deflection <= 0) continue

            const r = part.arm.copy(arm).add(offset)
            r.y -= part.radius
            const v = this.origin.crossVectors(angular, r)
            v.x += velocity[0] + steeringRate * offset.z
            v.y += velocity[1] + velocity[6 + index]
            v.z += velocity[2] - steeringRate * offset.x
            const rate = -v.applyQuaternion(orientation).dot(part.ray.normal)
            const damping = coupe.tireDamping * Math.min(1, part.deflection / .003)
            part.load = part.weight * Math.max(0, coupe.tireRate * part.deflection + damping * rate)
            this.load += part.load
            r.y += part.deflection / projection
            if (part.ray.normal.x || part.ray.normal.z) this.hasSlope = true
            this.normal.addScaledVector(part.ray.normal, part.load)
            this.arm.addScaledVector(r, part.load)
            this.pressureCenter.addScaledVector(part.ray.point, part.load)
        }
        if (this.load > 0) {
            if (this.hasSlope) this.normal.normalize()
            else this.normal.set(0,1,0)
            this.arm.divideScalar(this.load)
            this.pressureCenter.divideScalar(this.load)
        }
    }
}
