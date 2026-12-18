import { Quaternion, Vector3 } from 'three'

export type Pose = {
    position: Vector3
    orientation: Quaternion
}

function copyPose(target: Pose, source: Pose) {
    target.position.copy(source.position)
    target.orientation.copy(source.orientation)
}

export class PoseHistory {
    private readonly previous = { position: new Vector3(), orientation: new Quaternion() }
    private readonly current = { position: new Vector3(), orientation: new Quaternion() }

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
        target.position.lerpVectors(this.previous.position, this.current.position, alpha)
        target.orientation.slerpQuaternions(this.previous.orientation, this.current.orientation, alpha)
    }
}
