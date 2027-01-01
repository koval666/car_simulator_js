import { Vector3 } from 'three'
import { WallContacts, type BarrierContacts } from '../physics/collision'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import type { WallSegment, Walls } from '../world/obstacles'
import { grBox } from './grContact'
import type { DriveSample } from './grPrediction'

class WallSweep {
    private readonly from
    private readonly to
    private readonly normal = new Vector3()
    private readonly axis = new Vector3()
    private enter = 0
    private leave = 1
    private nearest = -Infinity
    private depth = 0

    constructor(private readonly sample: DriveSample,
        private readonly pose: DriveSample) {

        this.from = grBox(sample)
        this.to = grBox(pose)
    }

    private overlaps(start: number, end: number, axis: Vector3, sign: number) {
        if (start >= 0 && end >= 0) return false
        if (start >= 0) {
            const time = start / (start - end)
            if (time > this.enter) {
                this.enter = time
                this.normal.copy(axis).multiplyScalar(sign)
                this.depth = -end
            }
        } else {
            if (end >= 0) this.leave = Math.min(this.leave, start / (start - end))
            if (this.enter < 0 && start > this.nearest) {
                this.nearest = start
                this.normal.copy(axis).multiplyScalar(sign)
                this.depth = end < start ? -end : 0
            }
        }
        return this.enter < this.leave
    }

    private overlapsAxis(wall: WallSegment, axis: Vector3) {
        const x = (wall.x + wall.endX) / 2
        const z = (wall.z + wall.endZ) / 2
        const radius = Math.abs(wall.tx * axis.x + wall.tz * axis.z) * wall.length / 2
        const a = this.from.center
        const b = this.to.center
        const start = (a.x - x) * axis.x + (a.z - z) * axis.z
        const end = (b.x - x) * axis.x + (b.z - z) * axis.z
        const before = radius + this.from.radius(axis)
        const after = radius + this.to.radius(axis)
        return this.overlaps(start - before, end - after, axis, 1)
            && this.overlaps(-start - before, -end - after, axis, -1)
    }

    private hit(wall: WallSegment) {
        this.enter = -1
        this.leave = 1
        this.nearest = -Infinity
        if (!this.overlapsAxis(wall, this.axis.set(wall.tz, 0, -wall.tx))
            || !this.overlapsAxis(wall, this.from.right) || !this.overlapsAxis(wall, this.from.back)
            || !this.overlapsAxis(wall, this.to.right) || !this.overlapsAxis(wall, this.to.back)
            || this.depth <= 0 || this.leave <= 0) return

        const time = Math.max(0, this.enter)
        const y = this.sample.elevation.y + (this.pose.elevation.y - this.sample.elevation.y) * time
        const { vehicle } = this.pose
        const bottom = y - bodyGeometry(vehicle).sprungCenter[1]
        if (bottom + vehicle.front.tire.radius > wall.top || bottom + vehicle.body.height < wall.bottom) return
        return time
    }

    slide(walls: Walls) {
        const a = this.from.center
        const b = this.to.center
        const distance = Math.hypot(b.x - a.x, b.z - a.z)
        const reach = Math.hypot(this.from.halfWidth, this.from.halfLength)
        const minX = Math.min(a.x, b.x) - reach
        const maxX = Math.max(a.x, b.x) + reach
        const minZ = Math.min(a.z, b.z) - reach
        const maxZ = Math.max(a.z, b.z) + reach
        // Индекс TrackWalls включает запас 0,5 м вокруг габаритов кузова.
        const steps = Math.max(1, Math.ceil(distance))
        const correction = new Vector3()
        let first = 1
        let previous: readonly WallSegment[] | undefined
        for (let i = 0; i <= steps; i++) {
            const t = i / steps
            const nearby = walls.near(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t)
            if (nearby === previous) continue
            previous = nearby
            if (!nearby) continue
            for (const wall of nearby) {
                if (Math.max(wall.x, wall.endX) < minX || Math.min(wall.x, wall.endX) > maxX
                    || Math.max(wall.z, wall.endZ) < minZ || Math.min(wall.z, wall.endZ) > maxZ) continue
                const time = this.hit(wall)
                if (time === undefined || time >= first) continue
                first = time
                correction.copy(this.normal).multiplyScalar(this.depth)
            }
        }
        if (first === 1) return false
        b.add(correction)
        return true
    }

    result() {
        const { x, z } = this.to.center
        return { ...this.pose, x, z }
    }
}

export function visiblePoseAtWalls(sample: DriveSample | undefined,
    pose: DriveSample,
    barriers?: BarrierContacts) {

    if (!(barriers instanceof WallContacts) || !sample || pose === sample) return pose
    // При скачке между несвязанными позициями нельзя просматривать весь путь через трассу.
    if (Math.hypot(sample.x - pose.x, sample.z - pose.z) > 100) return sample
    const sweep = new WallSweep(sample, pose)
    if (!sweep.slide(barriers.walls)) return pose
    sweep.slide(barriers.walls)
    return sweep.result()
}
