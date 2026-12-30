import type { Surface, SurfaceFriction, SurfaceMaterial } from '../../world/surface'
import { Vector3, Quaternion } from 'three'
import type { wheelAxles } from '../../vehicle/coupe'
import { contactRateScale } from '../../vehicle/kinematics'

type Axle = typeof wheelAxles[number]

const normalStep = .005
const deflectionTolerance = 1e-8

export class AsphaltRay {
    readonly normal = new Vector3(0,1,0)
    readonly point = new Vector3()
    material: SurfaceMaterial = 'asphalt'
    friction = 1
    distance = Infinity
    hit = false

    cast(origin: Vector3, up: Vector3, extent: number, surface?: Surface) {
        this.distance = up.y > 0.01 ? origin.y / up.y : Infinity
        if (surface && up.y > 0.01) {
            this.distance = Math.min(extent, this.distance)
            for (let i = 0; i < 5; i++) {
                const h = surface.heightAt(origin.x - up.x * this.distance, origin.z - up.z * this.distance, origin.y)
                if (!Number.isFinite(h)) {
                    this.distance = Infinity
                    break
                }
                const next = (origin.y - h) / up.y
                const change = next - this.distance
                this.distance = next
                if (Math.abs(change) < 1e-6) break
            }
        }
        this.hit = this.distance >= 0 && this.distance <= extent
        this.point.copy(origin).addScaledVector(up, this.hit ? -this.distance : -extent)
        if (surface && this.hit) this.hit = this.measureContact(surface)
        else this.normal.set(0,1,0)
    }

    measureFriction(frictionAt: SurfaceFriction) {
        this.friction = this.hit ? Math.max(0, frictionAt(this.point.x, this.point.z)) : 0
    }

    measureContact(surface: Surface) {
        const contact = surface.contactAt(this.point.x, this.point.z, this.normal, this.point.y)
        if (!contact) return false
        this.material = contact.material
        this.friction = contact.friction
        return true
    }
}

class TreadArc {
    private readonly radial = new Vector3()
    private minimumHeight = 0
    private distanceSquared = 0
    private offset = 0
    private height = 0

    private probe(center: Vector3, axis: Vector3, offset: number, surface: Surface) {
        const height = surface.heightAt(center.x + axis.x * offset, center.z + axis.z * offset, center.y)
        if (height <= this.minimumHeight) return

        const vertical = center.y - height
        const distanceSquared = vertical ** 2 + offset ** 2
        if (distanceSquared >= this.distanceSquared) return

        this.distanceSquared = distanceSquared
        this.offset = offset
        this.height = height
    }

    findContact(center: Vector3,
        axis: Vector3,
        radius: number,
        depth: number,
        ray: AsphaltRay,
        surface: Surface) {
        const height = surface.heightAt(center.x, center.z, center.y)
        const clearance = center.y - height
        const inside = clearance < 0
        const maxDeflection = inside ? radius - clearance : radius
        if (depth + deflectionTolerance >= maxDeflection) return depth

        this.minimumHeight = inside ? -Infinity : center.y - radius + depth + deflectionTolerance
        this.distanceSquared = height > this.minimumHeight ? clearance ** 2 : Infinity
        this.height = height
        this.offset = 0

        let minimumVerticalSquared = -Infinity
        if (surface.staticContacts && surface.maximumHeightIn) {
            const dx = Math.abs(axis.x * radius)
            const dz = Math.abs(axis.z * radius)
            const maximum = surface.maximumHeightIn(center.x - dx, center.z - dz, center.x + dx, center.z + dz)
            if (maximum <= this.minimumHeight) return depth
            if (maximum < center.y) minimumVerticalSquared = (center.y - maximum) ** 2
        }

        let step = radius / Math.ceil(radius / .03)
        for (let d = step; d < radius; d += step) {
            if (minimumVerticalSquared + d ** 2 >= this.distanceSquared) break
            this.probe(center, axis, d, surface)
            this.probe(center, axis, -d, surface)
        }
        if (this.distanceSquared === Infinity) return depth

        const refinements = this.distanceSquared < step ** 2 ? 16 : 3
        for (let i = 0; i < refinements; i++) {
            const d = this.offset
            step *= .5
            this.probe(center, axis, d - step, surface)
            this.probe(center, axis, d + step, surface)
        }

        const distance = Math.sqrt(this.distanceSquared)
        const deflection = inside ? radius + distance : radius - distance
        if (deflection <= depth + deflectionTolerance) return depth

        ray.point.copy(center).addScaledVector(axis, this.offset)
        ray.point.y = this.height
        if (!ray.measureContact(surface)) return depth
        if (!inside && ray.normal.y < .7 && center.y > this.height) {
            this.radial.subVectors(center, ray.point).normalize()
            ray.normal.lerp(this.radial, Math.min(1, distance / normalStep)).normalize()
        }
        ray.hit = true
        return deflection
    }
}

function sample(index: number, axle: Axle) {
    const { halfPatchWidth, halfPatchLength, radius } = axle.tire
    const row = Math.floor(index / 3) - 1
    const column = index % 3 - 1
    return {
        lateral: column * halfPatchWidth,
        longitudinal: row * halfPatchLength,
        radius: radius - (row === 0 ? 0 : axle.shoulderGap),
        arcRadius: row === 0 ? radius : .12,
        weight: (row === 0 ? .5 : .25) * (column === 0 ? .5 : .25),
        ray: new AsphaltRay(),
        arm: new Vector3(),
        offset: new Vector3(),
        deflection: 0,
        load: 0
    }
}

export class ContactPatch {
    readonly samples: ReturnType<typeof sample>[]
    readonly pressureCenter = new Vector3()
    readonly rackVelocity = new Vector3()
    readonly arm = new Vector3()
    readonly normal = new Vector3()
    hasSlope = false
    private readonly origin = new Vector3()
    private readonly arcCenter = new Vector3()
    private readonly axis = new Vector3()
    private readonly inverse = new Quaternion()
    private readonly arc = new TreadArc()
    private readonly pointVelocity = new Vector3()
    private readonly supportPose = {
        mount: new Vector3(), orientation: new Quaternion(), up: new Vector3(),
        length: NaN, restLength: NaN, steer: NaN, camber: NaN
    }
    load = 0
    gravelLoad = 0

    constructor(readonly axle: Axle,
        private readonly frictionAt?: SurfaceFriction,
        private readonly surface?: Surface) {
        this.samples = Array.from({ length: 9 }, (_, i) => sample(i, axle))
    }

    private locateSupport(part: ReturnType<typeof sample>,
        mount: Vector3,
        orientation: Quaternion,
        up: Vector3,
        length: number,
        restLength: number) {
        const { ray, radius, arcRadius, offset } = part
        this.origin.copy(offset).applyQuaternion(orientation).add(mount)
        ray.cast(this.origin, up, restLength + this.axle.droop + radius, this.surface)
        const depth = length + radius - ray.distance
        const rayDeflection = ray.hit ? Math.max(0, depth * up.dot(ray.normal)) : 0
        part.deflection = rayDeflection
        if (this.surface && up.y > .01) {
            const center = this.arcCenter.copy(this.origin).addScaledVector(up, -length - radius)
            center.y += arcRadius
            part.deflection = this.arc.findContact(center, this.axis, arcRadius,
                rayDeflection, ray, this.surface)
        }
        if (this.frictionAt) ray.measureFriction(this.frictionAt)
        if (!part.deflection) return

        if (part.deflection > rayDeflection) {
            ray.distance = this.origin.distanceTo(ray.point)
            offset.subVectors(ray.point, mount).applyQuaternion(this.inverse)
            offset.y += length + radius
        } else {
            offset.y += depth
        }
    }

    private locateSamples(mount: Vector3,
        orientation: Quaternion,
        up: Vector3,
        length: number,
        restLength: number,
        steer: number,
        camber: number) {

        const pose = this.supportPose
        if (!this.frictionAt && (!this.surface || this.surface.staticContacts)
            && pose.length === length && pose.restLength === restLength
            && pose.steer === steer && pose.camber === camber
            && pose.mount.equals(mount) && pose.orientation.equals(orientation) && pose.up.equals(up)) return

        pose.mount.copy(mount)
        pose.orientation.copy(orientation)
        pose.up.copy(up)
        pose.length = length
        pose.restLength = restLength
        pose.steer = steer
        pose.camber = camber

        const c = Math.cos(steer)
        const s = Math.sin(steer)
        const cosCamber = Math.cos(camber)
        const sinCamber = Math.sin(camber)
        if (this.surface) {
            this.axis.set(s, 0, c).applyQuaternion(orientation).setY(0).normalize()
            this.inverse.copy(orientation).invert()
        }

        for (const part of this.samples) {
            const lateral = cosCamber * part.lateral - sinCamber * part.radius
            part.offset.set(c * lateral + s * part.longitudinal,
                part.radius * (1 - cosCamber) - sinCamber * part.lateral,
                c * part.longitudinal - s * lateral)
            this.locateSupport(part, mount, orientation, up, length, restLength)
        }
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
        index: number,
        camber: number,
        travelAxis: Vector3,
        tireRate: number) {
        this.locateSamples(mount, orientation, up, length, restLength, steer, camber)

        let meanSquaredDeflection = 0
        for (const part of this.samples) meanSquaredDeflection += part.weight * part.deflection ** 2
        const contactRate = tireRate * contactRateScale(meanSquaredDeflection, this.axle.shoulderGap)

        this.load = 0
        this.gravelLoad = 0
        this.hasSlope = false
        this.normal.set(0,0,0)
        this.arm.set(0,0,0)
        this.pressureCenter.set(0,0,0)
        const angular = this.pointVelocity.fromArray(velocity, 3)
        for (const part of this.samples) {
            part.load = 0
            if (part.deflection <= 0) continue

            const offset = part.offset
            const r = part.arm.copy(arm).add(offset)
            r.y -= part.radius
            const v = this.origin.crossVectors(angular, r)
            if (this.axle.kinematics) {
                v.x += travelAxis.x * velocity[6 + index] + this.rackVelocity.x
                v.z += travelAxis.z * velocity[6 + index] + this.rackVelocity.z
            }
            v.x += velocity[0] + steeringRate * offset.z
            v.y += velocity[1] + velocity[6 + index]
            v.z += velocity[2] - steeringRate * offset.x
            const rate = -v.applyQuaternion(orientation).dot(part.ray.normal)
            const damping = this.axle.tire.damping * Math.min(1, part.deflection / .003)
            part.load = part.weight * Math.max(0, contactRate * part.deflection + damping * rate)
            this.load += part.load
            if (part.ray.material === 'gravel') this.gravelLoad += part.load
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
