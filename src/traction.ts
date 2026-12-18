import type { Vector3 } from 'three'
import type { ContactPatch } from './patch'

type Sample = ContactPatch['samples'][number]
const stiffnessX = 70000
const stiffnessY = 55000

export class Traction {
    private readonly sample: Sample
    private steeringX = 0
    private steeringY = 0
    private softnessX = 0
    private softnessY = 0
    private limit = 0
    weight = 0
    x = 0
    y = 0
    slipRatio = 0
    slipAngle = 0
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
    }

    prepare(patch: ContactPatch,
        forward: Vector3,
        left: Vector3,
        vx: number,
        vy: number,
        yaw: number,
        steeringRate: number,
        rim: number,
        dt: number) {
        this.reset()
        const sample = this.sample
        if (!sample.load) return

        this.appliedLoad = sample.load
        this.weight = sample.load / patch.load
        this.capacity = sample.ray.friction * sample.load
        this.limit = this.capacity * dt
        this.x = sample.arm.dot(forward) - patch.arm.dot(forward)
        this.y = sample.arm.dot(left) - patch.arm.dot(left)
        this.steeringX = steeringRate * (sample.offset.z * forward.x - sample.offset.x * forward.z)
        this.steeringY = steeringRate * (sample.offset.z * left.x - sample.offset.x * left.z)
        const along = vx - yaw * this.y + this.steeringX
        const across = vy + yaw * this.x + this.steeringY
        const speed = Math.max(Math.abs(along), Math.abs(rim))
        const scale = Math.max(.1, speed)
        this.slipRatio = (rim - along) / scale
        this.slipAngle = Math.atan2(across, Math.max(.1, Math.abs(along)))
        if (!this.capacity) return

        const demand = Math.hypot(stiffnessX * this.slipRatio, stiffnessY * this.slipAngle)
        const ratio = demand / (patch.load * sample.ray.friction)
        const saturation = ratio > 1e-6 ? ratio / Math.tanh(ratio) : 1
        const blend = Math.min(1, Math.max(speed, Math.abs(across)) / 1.5)
        const softness = saturation * blend * blend * (3 - 2 * blend) / dt
        this.softnessX = softness * scale / stiffnessX
        const angleScale = Math.abs(across) > 1e-8 ? across / this.slipAngle : Math.max(.1, Math.abs(along))
        this.softnessY = softness * angleScale / stiffnessY
    }

    solve(slip: number, vy: number, yaw: number, along: number, across: number) {
        const sx = slip - yaw * this.y + this.steeringX
        const sy = vy + yaw * this.x + this.steeringY
        const bx = along * this.impulseX - this.weight * sx
        const by = across * this.impulseY - this.weight * sy
        const dx = along + this.softnessX
        const dy = across + this.softnessY
        this.impulseX = bx / dx
        this.impulseY = by / dy
        if (this.impulseX ** 2 + this.impulseY ** 2 > this.limit ** 2) {
            this.projectImpulse(bx, by, dx, dy)
        }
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
