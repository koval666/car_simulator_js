import { Vector3 } from 'three'
import type { Dynamics } from '../physics/dynamics'
import { coupe, hubs, massCenter, sprungCenter, sprungInertia, sprungMass } from '../vehicle/coupe'

const halfLength = coupe.length / 2
const halfWidth = coupe.width / 2
export const boxOffset = halfLength - coupe.wheelbase / 2 - coupe.frontOverhang - sprungCenter[2]
const massOffset = massCenter[2] - sprungCenter[2]
const yawInertia = sprungInertia[1] + sprungMass * massOffset ** 2
    + hubs.reduce((sum, [x, , z]) => sum + coupe.wheelMass * (x ** 2 + (z - massCenter[2]) ** 2), 0)
const friction = .35
const restitution = .12
export const releaseGap = .005
const penetrationTolerance = .0001

export type GrContact = {
    a: number
    b: number
    x: number
    z: number
    nx: number
    nz: number
    depth: number
    closingSpeed: number
    normalImpulse: number
    tangentImpulse: number
    started: boolean
}

function rearAxis(car: Dynamics) {
    return new Vector3(0, 0, 1).applyQuaternion(car.orientation).setY(0).normalize()
}

export function grPose(car: Dynamics) {
    const back = rearAxis(car)
    const { x, z } = car.center.clone().addScaledVector(back, boxOffset)
    return { x, z, yaw: Math.atan2(back.x, back.z) }
}

function perpendicular(axis: Vector3) {
    return new Vector3(axis.z, 0, -axis.x)
}

class GrBox {
    readonly right: Vector3

    constructor(readonly center: Vector3, readonly back: Vector3) {
        this.right = perpendicular(back)
    }

    radius(axis: Vector3) {
        return halfLength * Math.abs(this.back.dot(axis)) + halfWidth * Math.abs(this.right.dot(axis))
    }
}

class Body extends GrBox {
    readonly massPosition: Vector3
    readonly shift = new Vector3()
    private readonly yawAxis: Vector3

    constructor(readonly car: Dynamics) {
        const back = rearAxis(car)
        super(car.center.clone().addScaledVector(back, boxOffset), back)
        this.massPosition = car.center.clone().addScaledVector(this.back, massOffset)
        this.yawAxis = new Vector3(0, 1, 0).applyQuaternion(car.orientation.clone().invert())
    }

    pointSpeed(axis: Vector3, lever: number) {
        const arm = lever + massOffset * this.right.dot(axis)
        return this.car.linear.dot(axis) + this.car.angular.dot(this.yawAxis) * arm
    }

    applyImpulse(axis: Vector3, lever: number, impulse: number) {
        const spin = lever * impulse / yawInertia
        this.car.angular.addScaledVector(this.yawAxis, spin)
        this.car.linear.addScaledVector(axis, impulse / coupe.mass).addScaledVector(this.right, -massOffset * spin)
    }
}

function separatingAxis(a: GrBox, b: GrBox) {
    const delta = b.center.clone().sub(a.center)
    let depth = Infinity
    let normal = a.right
    let reference = a
    for (const body of [a, b]) {
        for (const axis of [body.right, body.back]) {
            const distance = delta.dot(axis)
            const overlap = a.radius(axis) + b.radius(axis) - Math.abs(distance)
            if (overlap < depth) {
                depth = overlap
                normal = axis.clone().multiplyScalar(distance < 0 ? -1 : 1)
                reference = body
            }
        }
    }
    return { depth, normal, reference }
}

type BoxPose = ReturnType<typeof grPose>

export function grBox({ x, z, yaw }: BoxPose) {
    return new GrBox(new Vector3(x, 0, z), new Vector3(Math.sin(yaw), 0, Math.cos(yaw)))
}

export function grSeparation(a: BoxPose, b: BoxPose): { depth: number, normal: Vector3 } {
    return separatingAxis(grBox(a), grBox(b))
}

export function grGap(a: BoxPose, b: BoxPose) {
    return -grSeparation(a, b).depth
}

function contactPoints(reference: Body, incident: Body, outward: Vector3) {
    const tangent = perpendicular(outward)
    const extent = reference.radius(tangent)
    const face = reference.center.clone().addScaledVector(outward, reference.radius(outward))

    const side = Math.abs(incident.right.dot(outward)) > Math.abs(incident.back.dot(outward))
    const axis = side ? incident.right : incident.back
    const edge = side ? incident.back : incident.right
    const halfEdge = side ? halfLength : halfWidth
    const offset = -Math.sign(axis.dot(outward)) * (side ? halfWidth : halfLength)
    const origin = incident.center.clone().addScaledVector(axis, offset).sub(face)
    const along = origin.dot(tangent)
    const slope = edge.dot(tangent)
    const start = (-extent - along) / slope
    const end = (extent - along) / slope
    const low = Math.max(-halfEdge, Math.min(start, end))
    const high = Math.min(halfEdge, Math.max(start, end))

    const points: Vector3[] = []
    for (const distance of [low, high]) {
        const point = origin.clone().addScaledVector(edge, distance)
        const gap = point.dot(outward)
        if (gap <= penetrationTolerance) points.push(point.addScaledVector(outward, -gap / 2).add(face))
        if (high - low < penetrationTolerance) break
    }
    return points
}

function leverArm(point: Vector3, center: Vector3, axis: Vector3) {
    return (point.z - center.z) * axis.x - (point.x - center.x) * axis.z
}

class Impulse {
    value = 0
    private readonly armA: number
    private readonly armB: number
    private readonly inverseMass: number

    constructor(private readonly a: Body,
        private readonly b: Body,
        point: Vector3,
        private readonly axis: Vector3) {
        this.armA = leverArm(point, a.massPosition, axis)
        this.armB = leverArm(point, b.massPosition, axis)
        this.inverseMass = 2 / coupe.mass + (this.armA ** 2 + this.armB ** 2) / yawInertia
    }

    closingSpeed() {
        return this.a.pointSpeed(this.axis, this.armA) - this.b.pointSpeed(this.axis, this.armB)
    }

    solve(targetSeparation: number, min: number, max: number) {
        const change = (this.closingSpeed() + targetSeparation) / this.inverseMass
        const next = Math.max(min, Math.min(max, this.value + change))
        this.a.applyImpulse(this.axis, this.armA, this.value - next)
        this.b.applyImpulse(this.axis, this.armB, next - this.value)
        this.value = next
    }
}

function preparePair(a: Body, b: Body, geometry: ReturnType<typeof separatingAxis>, started: boolean, positionOnly: boolean) {
    const { normal, reference, depth } = geometry
    const points = reference === a ? contactPoints(a, b, normal) : contactPoints(b, a, normal.clone().negate())
    const tangent = perpendicular(normal)
    const constraints = points.map(point => {
        const push = new Impulse(a, b, point, normal)
        const slide = new Impulse(a, b, point, tangent)
        const speed = push.closingSpeed()
        const bounce = started && speed >= 1 ? speed * restitution : 0
        return { point, push, slide, speed, bounce }
    })
    return { a, b, normal, depth, started, constraints, positionOnly }
}

type Pair = ReturnType<typeof preparePair>

function solvePair({ a, b, normal, depth, constraints, positionOnly }: Pair) {
    if (!positionOnly) {
        for (const { push, slide, bounce } of constraints) {
            push.solve(bounce, 0, Infinity)
            const limit = friction * push.value
            slide.solve(0, -limit, limit)
        }
    }
    const remaining = depth + a.shift.dot(normal) - b.shift.dot(normal)
    const correction = Math.max(0, remaining - penetrationTolerance) / 2
    a.shift.addScaledVector(normal, -correction)
    b.shift.addScaledVector(normal, correction)
}

function describePair(pair: Pair, bodies: Body[]): GrContact {
    const { a, b, normal, depth, started, constraints } = pair
    const normalImpulse = constraints.reduce((sum, row) => sum + row.push.value, 0)
    const tangentImpulse = constraints.reduce((sum, row) => sum + row.slide.value, 0)
    const position = new Vector3()
    let closingSpeed = 0
    for (const { point, push, speed } of constraints) {
        position.addScaledVector(point, normalImpulse ? push.value / normalImpulse : 1 / constraints.length)
        closingSpeed = Math.max(closingSpeed, speed)
    }
    return {
        a: bodies.indexOf(a), b: bodies.indexOf(b), x: position.x, z: position.z,
        nx: normal.x, nz: normal.z, depth, closingSpeed, normalImpulse, tangentImpulse, started
    }
}

export function sameNormal(contact: Pick<GrContact, 'nx' | 'nz'>, nx: number, nz: number) {
    return contact.nx * nx + contact.nz * nz > Math.SQRT1_2
}

export class GrContacts {
    private readonly touching = new Set<string>()

    copy() {
        const copy = new GrContacts()
        for (const key of this.touching) copy.touching.add(key)
        return copy
    }

    solve(cars: readonly Dynamics[],
        previous?: GrContact,
        allowed?: (a: number, b: number) => boolean): GrContact[] {

        const bodies = cars.map(car => new Body(car))
        const pairs: Pair[] = []
        for (let i = 0; i < bodies.length; i++) {
            for (let j = i + 1; j < bodies.length; j++) {
                const key = `${i}:${j}`
                if (allowed && !allowed(i, j)) {
                    this.touching.delete(key)
                    continue
                }
                const geometry = separatingAxis(bodies[i], bodies[j])
                if (geometry.depth < -releaseGap) this.touching.delete(key)
                if (geometry.depth < 0) continue

                const confirmed = !!previous && previous.a === i && previous.b === j
                    && sameNormal(previous, geometry.normal.x, geometry.normal.z)
                pairs.push(preparePair(bodies[i], bodies[j], geometry, !confirmed && !this.touching.has(key), confirmed))
                this.touching.add(key)
            }
        }
        if (!pairs.length) return []

        for (let iteration = 0; iteration < 24; iteration++) {
            for (const pair of pairs) solvePair(pair)
        }
        for (const body of bodies) body.car.center.add(body.shift)
        return pairs.map(pair => describePair(pair, bodies))
    }
}
