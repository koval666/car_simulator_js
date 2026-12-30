import { MathUtils, Quaternion, Vector3 } from 'three'

export type Pose = {
    steering: number
    brake: number
    rpm: number
    position: Vector3
    orientation: Quaternion
    wheels: {
        camber: number
        travel: number
        spin: number
        steer: number
        load: number
        fx: number
        fy: number
        normalX: number
        normalY: number
        normalZ: number
        pressureY: number
        pressureX: number
        pressureZ: number
    }[]
}

export function createPose(): Pose {
    return {
        steering: 0,
        brake: 0,
        rpm: 0,
        position: new Vector3(),
        orientation: new Quaternion(),
        wheels: Array.from({ length: 4 }, () => ({
            normalX: 0, normalY: 1, normalZ: 0, pressureY: 0,
            camber: 0, travel: 0, spin: 0, steer: 0, load: 0, fx: 0, fy: 0, pressureX: 0, pressureZ: 0
        }))
    }
}

export const historySteps = 8

export class PoseHistory {
    private readonly samples: { step: number, pose: Pose }[] = []
    private displayStep = 0

    get latest() { return this.samples.at(-1) }

    keepLatest() {
        if (this.samples.length > 1) this.samples.splice(0, this.samples.length - 1)
    }

    push(step: number, pose: Pose) {
        const samples = this.samples
        const latest = this.latest?.step
        if (step > 0 && step === latest) return
        if (latest !== undefined && step <= latest) {
            samples.length = 0
            this.displayStep = 0
        }
        samples.push({ step, pose })
        while (samples.length > 1 && samples[1].step <= step - historySteps) samples.shift()
    }

    interpolate(target: Pose, stepsAgo: number) {
        const samples = this.samples
        const latest = samples[samples.length - 1].step
        const step = MathUtils.clamp(latest - stepsAgo, Math.max(samples[0].step, this.displayStep), latest)
        this.displayStep = step
        let i = samples.length - 1
        while (i > 0 && samples[i - 1].step >= step) i--
        const a = samples[Math.max(0, i - 1)]
        const b = samples[i]
        const alpha = a === b ? 1 : (step - a.step) / (b.step - a.step)
        const previous = a.pose
        const current = b.pose
        target.steering = MathUtils.lerp(previous.steering, current.steering, alpha)
        target.brake = MathUtils.lerp(previous.brake, current.brake, alpha)
        target.rpm = MathUtils.lerp(previous.rpm, current.rpm, alpha)
        target.position.lerpVectors(previous.position, current.position, alpha)
        target.orientation.slerpQuaternions(previous.orientation, current.orientation, alpha)
        for (let i = 0; i < target.wheels.length; i++) {
            const from = previous.wheels[i]
            const to = current.wheels[i]
            const wheel = target.wheels[i]
            wheel.camber = MathUtils.lerp(from.camber, to.camber, alpha)
            wheel.travel = MathUtils.lerp(from.travel, to.travel, alpha)
            wheel.spin = MathUtils.lerp(from.spin, to.spin, alpha)
            wheel.steer = MathUtils.lerp(from.steer, to.steer, alpha)
            wheel.load = MathUtils.lerp(from.load, to.load, alpha)
            wheel.fx = MathUtils.lerp(from.fx, to.fx, alpha)
            wheel.fy = MathUtils.lerp(from.fy, to.fy, alpha)
            const blend = from.load === 0 ? 1 : to.load === 0 ? 0 : alpha
            wheel.normalX = MathUtils.lerp(from.normalX, to.normalX, blend)
            wheel.normalY = MathUtils.lerp(from.normalY, to.normalY, blend)
            wheel.normalZ = MathUtils.lerp(from.normalZ, to.normalZ, blend)
            wheel.pressureY = MathUtils.lerp(from.pressureY, to.pressureY, blend)
            wheel.pressureX = MathUtils.lerp(from.pressureX, to.pressureX, blend)
            wheel.pressureZ = MathUtils.lerp(from.pressureZ, to.pressureZ, blend)
        }
        return latest - step
    }
}
