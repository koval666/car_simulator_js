import type { Vector3 } from 'three'
import type { ContactPatch } from './patch'
import type { Tire } from './tire'

export type ContactWork = {
    slip: number
    longitudinal: number
    curbSlip: number
    curbShare: number
    grassShare: number
    gravelShare: number
    looseSlip: number
}

type Sample = ContactPatch['samples'][number]

export class PatchImpulse {
    x = NaN
    y = NaN
    moment = NaN
}

function slipSpeedScale(rim: number, along: number) {
    return Math.max(.1, Math.abs(rim), Math.abs(along))
}

export function longitudinalSlipRatio(rim: number, along: number) {
    return (rim - along) / slipSpeedScale(rim, along)
}

export class Traction {
    private readonly sample: Sample
    private steeringX = 0
    private steeringY = 0
    private steeringTwist = 0
    private staticShare = 0
    private twistShareX = 0
    private twistShareY = 0
    private twistMemoryX = 0
    private twistMemoryY = 0
    private twistResponseX = 0
    private twistResponseY = 0
    private camberSpeed = 0
    private memoryX = 0
    private memoryY = 0
    private softnessX = 0
    private softnessY = 0
    private limit = 0
    private limitSquared = NaN
    private denominatorX = NaN
    private denominatorY = NaN
    private projectedDenominatorY = NaN
    private lateralScale = 1
    weight = 0
    x = 0
    y = 0
    slipRatio = 0
    slipAngle = 0
    longitudinalDemand = 0
    slipAngleScale = 0
    rollingAngleScale = 0
    impulseX = 0
    impulseY = 0
    capacity = 0
    appliedLoad = 0

    constructor(sample: Sample) {
        this.sample = sample
    }

    reset() {
        this.appliedLoad = this.capacity = this.weight = 0
        this.x = this.y = 0
        this.impulseX = this.impulseY = 0
        this.slipAngle = this.slipRatio = 0
        this.longitudinalDemand = this.slipAngleScale = this.rollingAngleScale = 0
    }

    prepare(patch: ContactPatch,
        tire: Tire,
        forward: Vector3,
        left: Vector3,
        vx: number,
        vy: number,
        yaw: number,
        steeringRate: number,
        camber: number,
        rim: number,
        dt: number,
        previousX: number,
        previousY: number) {

        const oldX = this.impulseX
        const oldY = this.impulseY
        const oldWeight = this.weight
        this.reset()
        const sample = this.sample
        if (!sample.load) return

        this.appliedLoad = sample.load
        this.weight = sample.load / patch.load
        this.capacity = sample.ray.friction * tire.grip * sample.load
        this.limit = this.capacity * dt
        this.x = sample.arm.dot(forward) - patch.arm.dot(forward)
        this.y = sample.arm.dot(left) - patch.arm.dot(left)
        this.steeringX = steeringRate * (sample.offset.z * forward.x - sample.offset.x * forward.z)
        this.steeringY = steeringRate * (sample.offset.z * left.x - sample.offset.x * left.z)
        if (patch.axle.kinematics) {
            this.steeringX += patch.rackVelocity.dot(forward)
            this.steeringY += patch.rackVelocity.dot(left)
        }
        const along = vx - yaw * this.y + this.steeringX
        const across = vy + yaw * this.x + this.steeringY
        this.slipRatio = longitudinalSlipRatio(rim, along)
        const angleSpeed = Math.max(.1, Math.abs(along))
        this.slipAngle = Math.atan2(across, angleSpeed)
        if (!this.capacity) return

        const blend = Math.min(1, Math.max(Math.abs(vx), Math.abs(vy), Math.abs(rim)) / 1.5)
        const rolling = blend * blend * (3 - 2 * blend)
        const slip = along - rim
        const transport = Math.max(.1, Math.abs(rim))
        const { stiffnessX, stiffnessY, relaxationX, relaxationY, lateralScale } = tire
        this.lateralScale = lateralScale
        const brush = tire.stiffness / transport
        const grip = this.capacity / this.weight
        this.longitudinalDemand = brush * stiffnessX * slip / (3 * grip)
        this.rollingAngleScale = 3 * grip / (tire.stiffness * stiffnessY * lateralScale)
        this.slipAngleScale = this.rollingAngleScale * transport / angleSpeed

        const demand = brush * Math.hypot(stiffnessX * slip, stiffnessY * across * lateralScale)
        const slidingLength = Math.min(1, demand / (3 * grip))
        const slidingLoad = slidingLength ** 2 * (3 - 2 * slidingLength)
        const adhesionLength = 1 - slidingLength
        const adhesion = brush * adhesionLength ** 2
        const sliding = slidingLoad ? grip * slidingLoad / Math.hypot(slip, across * lateralScale) : 0
        const responseX = adhesion * stiffnessX + sliding
        const responseY = adhesion * stiffnessY + sliding
        this.camberSpeed = tire.camberGain * camber * Math.abs(along) * rolling * adhesion * stiffnessY / responseY

        const distance = transport * dt
        const retentionX = relaxationX * adhesionLength / (relaxationX * adhesionLength + distance)
        const retentionY = relaxationY * adhesionLength / (relaxationY * adhesionLength + distance)
        const responseShareX = 1 - rolling * retentionX
        const responseShareY = 1 - rolling * retentionY
        this.softnessX = rolling / (dt * responseX * responseShareX)
        this.softnessY = rolling / (dt * responseY * responseShareY)

        this.staticShare = 1 - rolling
        this.memoryX = retentionX * (oldX - this.staticShare * oldWeight * previousX) * this.softnessX
        this.memoryY = retentionY * (oldY - this.staticShare * oldWeight * previousY) * this.softnessY
        if (!this.staticShare) return

        this.twistShareX = this.staticShare / responseShareX
        this.twistShareY = this.staticShare / responseShareY
        const scale = slipSpeedScale(rim, along)
        const lengthX = relaxationX + scale * dt
        const lengthY = relaxationY + scale * dt
        this.steeringTwist = steeringRate * (forward.z * left.x - forward.x * left.z)
        this.twistMemoryX = (oldX - oldWeight * previousX) * relaxationX / lengthX
        this.twistMemoryY = (oldY - oldWeight * previousY) * relaxationY / lengthY
        const response = this.weight * tire.stiffness * dt * dt
        this.twistResponseX = response * stiffnessX / lengthX
        this.twistResponseY = response * stiffnessY / lengthY
    }

    momentImpulse(trail: number, squared = this.impulseX ** 2 + (this.impulseY * this.lateralScale) ** 2) {
        const arm = this.x - trail * Math.max(0, 1 - squared / this.limitSquared)
        return arm * this.impulseY - this.y * this.impulseX
    }

    prepareSolver(along: number, across: number) {
        this.limitSquared = this.limit ** 2
        this.denominatorX = along + this.softnessX
        this.denominatorY = across + this.softnessY
        this.projectedDenominatorY = this.denominatorY / this.lateralScale ** 2
    }

    static solvePatch(parts: readonly Traction[],
        count: number,
        slip: number,
        vy: number,
        yaw: number,
        along: number,
        across: number,
        totalX: number,
        totalY: number,
        trail: number,
        result: PatchImpulse) {

        let jx = 0
        let jy = 0
        let moment = 0
        for (let i = 0; i < count; i++) {
            const part = parts[i]
            const x = part.x
            const y = part.y
            const weight = part.weight
            const oldX = part.impulseX
            const oldY = part.impulseY
            const sx = slip - yaw * y + part.steeringX
            const sy = vy + yaw * x + part.steeringY
            let bx = along * oldX + part.memoryX - weight * sx
            let by = across * oldY + part.memoryY - weight * (sy + part.camberSpeed)
            if (part.staticShare) {
                const twist = yaw + part.steeringTwist
                const relativeX = -twist * y
                const relativeY = twist * x
                const elasticX = weight * totalX + part.twistMemoryX - part.twistResponseX * relativeX
                const elasticY = weight * totalY + part.twistMemoryY - part.twistResponseY * relativeY
                bx += part.staticShare * along * (elasticX - oldX) + part.twistShareX * weight * relativeX
                by += part.staticShare * across * (elasticY - oldY) + part.twistShareY * weight * relativeY
            }

            const dx = part.denominatorX
            const dy = part.denominatorY
            const scale = part.lateralScale
            const limitSquared = part.limitSquared
            let ix = bx / dx
            let iy = by / dy
            let squared = ix ** 2 + (iy * scale) ** 2
            if (squared > limitSquared) {
                part.projectImpulse(bx, by / scale, dx, part.projectedDenominatorY)
                ix = part.impulseX
                iy = part.impulseY / scale
                squared = ix ** 2 + (iy * scale) ** 2
            }
            part.impulseX = ix
            part.impulseY = iy
            jx += ix
            jy += iy
            moment += part.momentImpulse(trail, squared)
        }

        result.x = jx
        result.y = jy
        result.moment = moment
    }

    accumulateWork(work: ContactWork, slip: number, vy: number, yaw: number) {
        const { material } = this.sample.ray
        if (material === 'curb') work.curbShare += this.weight
        if (material === 'grass') work.grassShare += this.weight
        if (material === 'gravel') work.gravelShare += this.weight

        const sx = slip - yaw * this.y + this.steeringX
        const sy = vy + yaw * this.x + this.steeringY
        const energy = Math.max(0, -this.impulseX * sx - this.impulseY * sy)
        if (!energy) return

        work.slip += energy
        work.longitudinal += energy * sx ** 2 / (sx ** 2 + sy ** 2)
        if (material === 'curb') work.curbSlip += energy
        if (material === 'grass' || material === 'gravel') work.looseSlip += energy
    }

    private projectImpulse(bx: number, by: number, dx: number, dy: number) {
        let lambda = Math.max(0, Math.sqrt(bx * bx + by * by) / this.limit - Math.max(dx, dy))
        for (let i = 0; i < 6; i++) {
            const x = bx / (dx + lambda)
            const y = by / (dy + lambda)
            const squared = x * x + y * y
            const scale = this.limit / Math.sqrt(squared)
            this.impulseX = x * scale
            this.impulseY = y * scale
            if (scale >= 1 - 1e-9) break
            const gradient = x * x / (dx + lambda) + y * y / (dy + lambda)
            lambda += (1 - scale) * squared / (scale * gradient)
        }
    }
}
