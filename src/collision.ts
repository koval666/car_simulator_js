import { Vector3, Quaternion } from 'three'
import { coupe, sprungCenter } from './coupe'
import { Constraint, dot, type Inertia } from './inertia'
import { bounds, storeBox } from './parking'

const halfWidth = coupe.width / 2
const halfLength = coupe.length / 2
const bodyOffsetZ = halfLength - coupe.wheelbase / 2 - coupe.frontOverhang - sprungCenter[2]
const storeX = (storeBox.minX + storeBox.maxX) / 2
const storeZ = (storeBox.minZ + storeBox.maxZ) / 2
const storeHalfWidth = (storeBox.maxX - storeBox.minX) / 2
const storeHalfLength = (storeBox.maxZ - storeBox.minZ) / 2
const signs = [-1, 1]
const margin = .25

class WallContact extends Constraint {
    readonly arm = new Vector3()
    readonly tangent = new Constraint()
    face = 0
    normalSpeed = 0
    tangentSpeed = 0
    gap = 0
    minimumSpeed = 0

    solve(velocity: Float64Array) {
        const difference = this.minimumSpeed - dot(this.row, velocity)
        this.apply(velocity, Math.max(0, this.impulse + difference / this.inverseMass))
    }
}

export class ParkingContacts {
    private readonly inverse = new Quaternion()
    private readonly contacts: WallContact[] = []
    private count = 0
    private readonly arm = new Vector3()
    private readonly axis = new Vector3()
    private readonly back = new Vector3();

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
        const back = this.back.set(0,0,1).applyQuaternion(orientation).setY(0).normalize()
        const c = back.z
        const s = back.x
        const dx = storeX - center.x - bodyOffsetZ * s
        const dz = storeZ - center.z - bodyOffsetZ * c

        for (const side of signs) {
            for (const end of signs) {
                const x = side * halfWidth
                const z = end * halfLength + bodyOffsetZ
                const rx = c * x + s * z
                const rz = c * z - s * x
                const wx = center.x + rx
                const wz = center.z + rz
                this.arm.set(rx,0,rz).applyQuaternion(this.inverse)
                this.add(bounds - Math.abs(wx), -Math.sign(wx), 0)
                this.add(bounds - Math.abs(wz), 0, -Math.sign(wz))
                this.checkCorner(wx - storeX, wz - storeZ, storeHalfWidth, storeHalfLength, 1, 0)

                const sx = dx + side * storeHalfWidth
                const sz = dz + end * storeHalfLength
                this.arm.set(sx + bodyOffsetZ * s, 0, sz + bodyOffsetZ * c).applyQuaternion(this.inverse)
                this.checkCorner(sx * c - sz * s, sz * c + sx * s, halfWidth, halfLength, -c, -s)
            }
        }

        for (let i = 0; i < this.count; i++) {
            const contact = this.contacts[i]
            contact.minimumSpeed = (contact.gap >= 0 ? -contact.gap : -.2 * contact.gap) / dt
            contact.prepare(inertia)
            contact.normalSpeed = dot(contact.row, velocity)
            contact.tangentSpeed = dot(contact.tangent.row, velocity)
        }
    }

    private checkCorner(x: number, z: number, halfX: number, halfZ: number, c: number, s: number) {
        const gapX = Math.abs(x) - halfX
        const gapZ = Math.abs(z) - halfZ
        if (gapX > 0 && gapZ > 0) return
        if (gapX > gapZ) this.add(gapX, Math.sign(x) * c, -Math.sign(x) * s)
        else this.add(gapZ, Math.sign(z) * s, Math.sign(z) * c)
    }

    private add(gap: number, nx: number, nz: number) {
        if (gap > margin) return
        const contact = this.contacts[this.count] ??= new WallContact()
        this.count++
        contact.gap = gap
        contact.arm.copy(this.arm)
        contact.face = Math.abs(nx) > Math.abs(nz) ? (nx > 0 ? 0 : 1) : (nz > 0 ? 2 : 3)
        contact.tangent.setPoint(this.arm, this.axis.set(-nz,0,nx).applyQuaternion(this.inverse))
        contact.setPoint(this.arm, this.axis.set(nx,0,nz).applyQuaternion(this.inverse))
    }

    solve(velocity: Float64Array) {
        for (let i = 0; i < this.count; i++) this.contacts[i].solve(velocity)
    }
}
