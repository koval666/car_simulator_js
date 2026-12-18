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

function copyPose(target: Pose, source: Pose) {
    target.steering = source.steering
    target.brake = source.brake
    target.rpm = source.rpm
    target.position.copy(source.position)
    target.orientation.copy(source.orientation)
    for (let i = 0; i < source.wheels.length; i++) {
        Object.assign(target.wheels[i], source.wheels[i])
    }
}

export class PoseHistory {
    private readonly previous = createPose()
    private readonly current = createPose()

    constructor(initial: Pose) {
        this.reset(initial)
    }

    reset(initial: Pose) {
        copyPose(this.previous, initial)
        copyPose(this.current, initial)
    }

    push(next: Pose) {
        copyPose(this.previous, this.current)
        copyPose(this.current, next)
    }

    interpolate(target: Pose, alpha: number) {
        target.steering = MathUtils.lerp(this.previous.steering, this.current.steering, alpha)
        target.brake = MathUtils.lerp(this.previous.brake, this.current.brake, alpha)
        target.rpm = MathUtils.lerp(this.previous.rpm, this.current.rpm, alpha)
        target.position.lerpVectors(this.previous.position, this.current.position, alpha)
        target.orientation.slerpQuaternions(this.previous.orientation, this.current.orientation, alpha)
        for (let i = 0; i < target.wheels.length; i++) {
            const from = this.previous.wheels[i]
            const to = this.current.wheels[i]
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
    }
}
