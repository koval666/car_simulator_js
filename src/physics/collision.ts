import { Vector3, Quaternion } from 'three'
import { bodyOffset, bodyPitch, coupe, sprungCenter } from '../vehicle/coupe'
import { rotateBodyVector, type Point } from '../vehicle/profile'
import { Constraint, dot, type Inertia } from './inertia'
import type { Surface } from '../world/surface'
import { AsphaltRay } from './tires/patch'
import type { Box, Walls, WallDirection, WallSegment } from '../world/obstacles'

const halfWidth = coupe.width / 2
const halfLength = coupe.length / 2
const shellBase = coupe.radius
const halfHeight = (coupe.height - shellBase) / 2
const nose = -coupe.wheelbase / 2 - coupe.frontOverhang
const tail = nose + coupe.length
const boxArm = bodyArm([0, shellBase + halfHeight, halfLength + nose])
const boxUp = new Vector3().fromArray(rotateBodyVector([0, halfHeight, 0], bodyPitch))
const boxBack = new Vector3().fromArray(rotateBodyVector([0, 0, halfLength], bodyPitch))
const signs = [-1, 1]
const margin = .25
const wallFriction = .55

class ContactNormal extends Constraint {
    minimumSpeed = 0

    solve(velocity: Float64Array) {
        const difference = this.minimumSpeed - dot(this.row, velocity)
        this.apply(velocity, Math.max(0, this.impulse + difference / this.inverseMass))
    }
}

class WallContact extends ContactNormal {
    readonly arm = new Vector3()
    readonly normal = new Vector3()
    readonly tangent = new Constraint()
    face = 0
    normalSpeed = 0
    tangentSpeed = 0
    gap = 0

    solve(velocity: Float64Array) {
        super.solve(velocity)
        const { tangent } = this
        if (!this.impulse && !tangent.impulse) return

        const limit = wallFriction * this.impulse
        const impulse = tangent.impulse - dot(tangent.row, velocity) / tangent.inverseMass
        tangent.apply(velocity, Math.max(-limit, Math.min(limit, impulse)))
    }
}

export abstract class BarrierContacts {
    protected readonly inverse = new Quaternion()
    private readonly contacts: WallContact[] = []
    private count = 0
    protected readonly arm = new Vector3()
    private readonly axis = new Vector3()
    protected readonly offset = new Vector3()
    protected readonly halfAxes = [new Vector3(), new Vector3(), new Vector3()]
    private readonly correction = new Vector3();

    hasCandidates() {
        return this.count > 0
    }

    *activeContacts() {
        for (let i = 0; i < this.count; i++) {
            const contact = this.contacts[i]
            if (contact.impulse > 0) yield contact
        }
    }

    prepare(center: Vector3,
        orientation: Quaternion,
        inertia: Inertia,
        velocity: Float64Array,
        dt: number) {

        this.count = 0
        this.inverse.copy(orientation).invert()
        const [right, up, back] = this.halfAxes
        right.set(halfWidth, 0, 0).applyQuaternion(orientation)
        up.copy(boxUp).applyQuaternion(orientation)
        back.copy(boxBack).applyQuaternion(orientation)
        this.offset.copy(boxArm).applyQuaternion(orientation)
        this.collect(center)

        for (let i = 0; i < this.count; i++) {
            const contact = this.contacts[i]
            contact.minimumSpeed = -Math.max(0, contact.gap) / dt
            contact.prepare(inertia)
            contact.tangent.prepare(inertia)
            contact.normalSpeed = dot(contact.row, velocity)
            contact.tangentSpeed = dot(contact.tangent.row, velocity)
        }
    }

    protected abstract collect(center: Vector3): void

    protected vertex(side: number, end: number, level: number) {
        const [right, up, back] = this.halfAxes
        const x = this.offset.x + side * right.x + end * back.x + level * up.x
        const z = this.offset.z + side * right.z + end * back.z + level * up.z
        return this.arm.set(x, 0, z)
    }

    protected projectedGap(x: number, z: number, nx: number, nz: number) {
        let gap = Math.abs(x * nx + z * nz)
        for (const axis of this.halfAxes) gap -= Math.abs(axis.x * nx + axis.z * nz)
        return gap
    }

    protected checkCorner(x: number,
        z: number,
        neighbors?: WallDirection[],
        tx = 0,
        tz = 0) {

        const dx = x - this.offset.x
        const dz = z - this.offset.z
        let gap = -Infinity
        let nx = 0
        let nz = 0
        for (const edge of this.halfAxes) {
            const length = Math.hypot(edge.x, edge.z)
            if (!length) continue

            const ax = edge.z / length
            const az = -edge.x / length
            const distance = ax * dx + az * dz
            const separation = this.projectedGap(dx, dz, ax, az)
            if (separation > margin) return
            if (separation > gap) {
                gap = separation
                nx = -Math.sign(distance) * ax
                nz = -Math.sign(distance) * az
            }
        }

        if (neighbors) {
            if (nx * tx + nz * tz > 1e-8) return
            for (const direction of neighbors) {
                if (nx * direction.x + nz * direction.z > 1e-8) return
            }
        }
        if (gap > 0) {
            const px = dx + nx * gap
            const pz = dz + nz * gap
            for (const edge of this.halfAxes) {
                if (this.projectedGap(px, pz, edge.z, -edge.x) > 1e-10) return
            }
        }

        this.arm.set(x, 0, z).applyQuaternion(this.inverse)
        this.add(gap, nx, nz)
    }

    protected add(gap: number, nx: number, nz: number) {
        if (gap > margin) return
        const contact = this.contacts[this.count] ??= new WallContact()
        this.count++
        contact.gap = gap
        contact.normal.set(nx, 0, nz)
        contact.arm.copy(this.arm)
        contact.face = Math.abs(nx) > Math.abs(nz) ? (nx > 0 ? 0 : 1) : (nz > 0 ? 2 : 3)
        contact.tangent.setPoint(this.arm, this.axis.set(-nz,0,nx).applyQuaternion(this.inverse))
        contact.setPoint(this.arm, this.axis.set(nx,0,nz).applyQuaternion(this.inverse))
    }

    solve(velocity: Float64Array) {
        for (let i = 0; i < this.count; i++) this.contacts[i].solve(velocity)
    }

    separate(center: Vector3) {
        const correction = this.correction.set(0, 0, 0)
        for (let i = 0; i < this.count; i++) {
            const { gap, normal } = this.contacts[i]
            const depth = -gap - normal.dot(correction)
            if (depth > 0) correction.addScaledVector(normal, depth)
        }
        center.add(correction)
    }
}

export class BoxContacts extends BarrierContacts {
    private readonly x: number
    private readonly z: number
    private readonly halfWidth: number
    private readonly halfLength: number

    constructor(private readonly bounds: number, box: Box) {
        super()
        this.x = (box.minX + box.maxX) / 2
        this.z = (box.minZ + box.maxZ) / 2
        this.halfWidth = (box.maxX - box.minX) / 2
        this.halfLength = (box.maxZ - box.minZ) / 2
    }

    protected collect(center: Vector3) {
        for (const side of signs) {
            for (const end of signs) {
                for (const level of signs) {
                    const { x, z } = this.vertex(side, end, level)
                    this.checkVertex(center, x, z)
                }

                this.checkCorner(this.x + side * this.halfWidth - center.x,
                    this.z + end * this.halfLength - center.z)
            }
        }
    }

    private checkVertex(center: Vector3, x: number, z: number) {
        const wx = center.x + x
        const wz = center.z + z
        this.arm.set(x, 0, z).applyQuaternion(this.inverse)
        this.add(this.bounds - Math.abs(wx), -Math.sign(wx), 0)
        this.add(this.bounds - Math.abs(wz), 0, -Math.sign(wz))

        const dx = wx - this.x
        const dz = wz - this.z
        const gapX = Math.abs(dx) - this.halfWidth
        const gapZ = Math.abs(dz) - this.halfLength
        if (gapX > 0 && gapZ > 0) return
        if (gapX > gapZ) this.add(gapX, Math.sign(dx), 0)
        else this.add(gapZ, 0, Math.sign(dz))
    }
}

export class WallContacts extends BarrierContacts {
    constructor(readonly walls: Walls) {
        super()
    }

    protected collect(center: Vector3) {
        const walls = this.walls.near(center.x, center.z)
        if (!walls) return

        const [right, up, back] = this.halfAxes
        const halfY = Math.abs(right.y) + Math.abs(up.y) + Math.abs(back.y)
        const y = center.y + this.offset.y
        for (const wall of walls) {
            if (y + halfY < wall.bottom || y - halfY > wall.top) continue
            this.checkSegment(center, wall)
        }
    }

    private checkSegment(center: Vector3, wall: WallSegment) {
        const { tx, tz, length } = wall
        const x = wall.x - center.x
        const z = wall.z - center.z
        const dx = x - this.offset.x
        const dz = z - this.offset.z
        const direction = dx * tz - dz * tx > 0 ? -1 : 1
        const nx = direction * tz
        const nz = -direction * tx
        const gap = this.projectedGap(dx, dz, nx, nz)
        if (gap > margin) return

        let bodyGap = -Infinity
        const midX = dx + tx * length / 2
        const midZ = dz + tz * length / 2
        for (const edge of this.halfAxes) {
            const size = Math.hypot(edge.x, edge.z)
            if (!size) continue
            const ax = edge.z / size
            const az = -edge.x / size
            const radius = Math.abs(tx * ax + tz * az) * length / 2
            bodyGap = Math.max(bodyGap, this.projectedGap(midX, midZ, ax, az) - radius)
            if (bodyGap > margin) return
        }

        if (bodyGap >= gap - 1e-10) {
            this.checkCorner(x, z, wall.atStart, tx, tz)
            this.checkCorner(wall.endX - center.x, wall.endZ - center.z, wall.atEnd, -tx, -tz)
            // На коротком звене сплошной стены оба стыка могут быть внутри кузова.
            // После глубокого сдвига контакт тогда даёт только проекция вершины на звено.
            if (bodyGap > gap + 1e-10 && (bodyGap > 0 || !wall.atStart.length || !wall.atEnd.length)) return
        }

        for (const side of signs) {
            for (const end of signs) {
                for (const level of signs) {
                    const { x: vx, z: vz } = this.vertex(side, end, level)
                    const along = (vx - x) * tx + (vz - z) * tz
                    if (along < 0 || along > length) continue

                    this.arm.set(vx, 0, vz).applyQuaternion(this.inverse)
                    this.add((vx - x) * nx + (vz - z) * nz, nx, nz)
                }
            }
        }
    }
}

const groundFriction = .45

function coupeShell(): Point[] {
    const base = coupe.floorColliders ? undefined : shellBase
    const halfShell: [number, number | undefined, number][] = [
        [.75, base, nose], [.75, .61, nose], [.75, .70, -1.98], [.78, .752, -1.74],
        [halfWidth, base, -coupe.wheelbase / 2], [halfWidth, .75, -coupe.wheelbase / 2],
        [halfWidth, base, coupe.wheelbase / 2], [halfWidth, .84, coupe.wheelbase / 2],
        [.78, base, tail], [.78, .916, tail],
        [.617, 1.258, -.15], [.598, 1.297, .04], [.59, coupe.height, .34], [.601, 1.268, .75]
    ]
    return halfShell.flatMap(([width, y, z]) =>
        y === undefined ? [] : signs.map((side): Point => [width * side, y, z]))
}

function bodyArm(point: Point) {
    const [x, y, z] = rotateBodyVector(point, bodyPitch)
    return new Vector3(x + bodyOffset[0] - sprungCenter[0],
        y + bodyOffset[1] - sprungCenter[1],
        z + bodyOffset[2] - sprungCenter[2])
}

function groundContactArms() {
    const points = [...(coupe.shellPoints ?? coupeShell())]
    for (const { center, size } of coupe.floorColliders ?? []) {
        const bottom = center[1] - size[1] / 2
        for (const x of [-.5, 0, .5]) {
            for (const z of [-.5, 0, .5]) {
                points.push([center[0] + x * size[0], bottom, center[2] + z * size[2]])
            }
        }
    }
    return points.map(bodyArm)
}

const shell = groundContactArms()

class GroundContact extends ContactNormal {
    readonly across = new Constraint()
    readonly along = new Constraint()

    solve(velocity: Float64Array) {
        super.solve(velocity)
        const { across, along } = this
        if (!this.impulse && !across.impulse && !along.impulse) return

        const inverseMass = across.inverseMass + along.inverseMass
        const x = across.impulse - dot(across.row, velocity) / inverseMass
        const z = along.impulse - dot(along.row, velocity) / inverseMass
        const magnitude = Math.hypot(x, z)
        const limit = groundFriction * this.impulse
        const scale = magnitude > limit ? limit / magnitude : 1
        across.apply(velocity, x * scale)
        along.apply(velocity, z * scale)
    }
}

export class GroundContacts {
    private pendingInertia?: Inertia
    private readonly contacts: GroundContact[] = []
    private count = 0
    private readonly ray = new AsphaltRay()
    private readonly axis = new Vector3()
    private readonly localNormal = new Vector3()

    constructor(private readonly surface?: Surface) {}

    private gap(arm: Vector3, center: Vector3, orientation: Quaternion) {
        const point = this.ray.point.copy(arm).applyQuaternion(orientation).add(center)
        return point.y - (this.surface ? this.surface.heightAt(point.x, point.z, point.y) : 0)
    }

    prepare(center: Vector3,
        orientation: Quaternion,
        inverse: Quaternion,
        inertia: Inertia,
        dt: number) {
        this.pendingInertia = inertia
        this.count = 0
        for (const arm of shell) {
            const gap = this.gap(arm, center, orientation)
            if (gap > margin) continue

            const { normal, point } = this.ray
            if (this.surface && !this.surface.contactAt(point.x, point.z, normal, point.y)) continue
            const contact = this.contacts[this.count] ??= new GroundContact()
            this.count++
            contact.minimumSpeed = -Math.max(0, gap) * normal.y / dt
            contact.setPoint(arm, this.localNormal.copy(normal).applyQuaternion(inverse))
            contact.impulse = 0
            this.axis.set(normal.y, -normal.x, 0).normalize()
            contact.across.setPoint(arm, this.axis.applyQuaternion(inverse))
            contact.across.impulse = 0
            contact.along.setPoint(arm, this.axis.cross(this.localNormal))
            contact.along.impulse = 0
        }
    }

    private canSkipImpulses(velocity: Float64Array) {
        // При сложении с нулевым импульсом знак отрицательного нуля может измениться.
        for (let i = 0; i < velocity.length; i++) {
            if (Object.is(velocity[i], -0)) return false
        }
        for (let i = 0; i < this.count; i++) {
            const contact = this.contacts[i]
            if (!(contact.minimumSpeed <= dot(contact.row, velocity))) return false
        }
        return true
    }

    private prepareResponses(inertia: Inertia) {
        for (let i = 0; i < this.count; i++) {
            const contact = this.contacts[i]
            contact.prepare(inertia)
            contact.across.prepare(inertia)
            contact.along.prepare(inertia)
        }
    }

    solve(velocity: Float64Array) {
        if (!this.count) return
        const inertia = this.pendingInertia
        if (inertia) {
            if (this.canSkipImpulses(velocity)) return
            this.prepareResponses(inertia)
            this.pendingInertia = undefined
        }

        for (let i = 0; i < this.count; i++) this.contacts[i].solve(velocity)
    }

    hasNormalImpulse() {
        for (let i = 0; i < this.count; i++) {
            if (this.contacts[i].impulse > 0) return true
        }
        return false
    }

    separate(center: Vector3, orientation: Quaternion) {
        let penetration = 0
        for (const arm of shell) {
            penetration = Math.max(penetration, -this.gap(arm, center, orientation))
        }
        center.y += penetration
    }
}
