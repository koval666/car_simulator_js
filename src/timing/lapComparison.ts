import { Quaternion, Vector3 } from 'three'
import { sprungCenter } from '../vehicle/coupe'
import type { Course } from '../world/tracks/course'
import type { LapSample } from './lapTrace'
import { courseCenters } from './courseMap'

class CourseDistance {
    private readonly segments
    private readonly zero
    private readonly finish
    private nearest = 0
    length = 0
    backwards = false

    constructor(course: Course) {
        const centers = courseCenters(course)
        this.segments = centers.map(({ x, z }, i) => {
            const end = centers[(i + 1) % centers.length]
            const dx = end.x - x, dz = end.z - z
            const length = Math.hypot(dx, dz)
            const start = this.length
            this.length += length
            return { x, z, start, length, ux: dx / length, uz: dz / length }
        })
        const [x, z, u, v] = course.gates[0]
        const width = Math.hypot(u - x, v - z)
        this.finish = { x, z, nx: (v - z) / width, nz: (x - u) / width }
        this.zero = this.project((x + u) / 2, (z + v) / 2, true)
    }

    private project(x: number, z: number, full: boolean): number {
        const count = this.segments.length
        const first = full ? 0 : this.nearest - 12 + count * 2
        let min = Infinity, distance = 0, nearest = 0
        for (let i = first; i < first + (full ? count : 25); i++) {
            const segment = this.segments[i % count]
            const { ux, uz, start, length } = segment
            const dx = x - segment.x, dz = z - segment.z
            const along = Math.max(0, Math.min(length, dx * ux + dz * uz))
            const error = (dx - along * ux) ** 2 + (dz - along * uz) ** 2
            if (error >= min) continue
            min = error
            distance = start + along
            nearest = i % count
        }
        if (!full && (min > 225 || nearest === first % count || nearest === (first + 24) % count)) {
            return this.project(x, z, true)
        }
        this.nearest = nearest
        return distance
    }

    at(x: number, z: number, nearFinish: boolean, velocity?: number[]) {
        let distance = (this.project(x, z, false) - this.zero + this.length * 1.5) % this.length - this.length / 2
        const { ux, uz } = this.segments[this.nearest]
        this.backwards = !!velocity && velocity[0] * ux + velocity[2] * uz < -.1
        if (Math.abs(distance) < 12) {
            const gate = this.finish
            const offset = (x - gate.x) * gate.nx + (z - gate.z) * gate.nz
            distance = offset + (distance - offset) * Math.min(1, Math.abs(offset) / 12)
            return nearFinish ? this.length + Math.min(distance, 0) : Math.max(distance, 0)
        }
        return distance < 0 ? distance + this.length : distance
    }
}

function bracket(values: number[], target: number) {
    let lo = 0, hi = values.length - 1
    while (hi - lo > 1) {
        const mid = (hi + lo) >> 1
        if (values[mid] <= target) lo = mid
        else hi = mid
    }
    return lo
}

class LapPace {
    private readonly distances = [0]
    private readonly arrivals = [0]

    record(course: CourseDistance, time: number, x: number, z: number) {
        const previous = this.distances.at(-1)!
        const distance = course.at(x, z, previous > course.length / 2)
        if (distance <= previous || distance >= course.length || distance - previous > course.length / 2) return
        this.distances.push(distance)
        this.arrivals.push(time)
    }

    finish(length: number, time: number) {
        this.distances.push(length)
        this.arrivals.push(time)
    }

    timeAt(distance: number) {
        const i = bracket(this.distances, distance)
        const t = (distance - this.distances[i]) / (this.distances[i + 1] - this.distances[i])
        return this.arrivals[i] + (this.arrivals[i + 1] - this.arrivals[i]) * t
    }
}

export class LapComparison {
    private readonly firstSplit: number
    private readonly mass = new Vector3()
    private readonly course
    private readonly reference = new LapPace()
    private readonly times
    private readonly position = new Vector3()
    private readonly orientation = new Quaternion()
    private readonly ghost = { position: new Vector3(), orientation: new Quaternion() }

    constructor(course: Course, private readonly samples: LapSample[]) {
        this.course = new CourseDistance(course)
        const [x, z, u, v] = course.gates[1]
        this.firstSplit = this.course.at((x + u) / 2, (z + v) / 2, false)
        this.times = samples.map(row => row[0])
        for (let i = 1; i < samples.length - 1; i++) {
            const row = samples[i]
            const { x, z } = this.center(this.position.fromArray(row, 1), this.orientation.fromArray(row, 4))
            this.reference.record(this.course, row[0], x, z)
        }
        this.reference.finish(this.course.length, this.duration)
    }

    get duration() { return this.times.at(-1)! }

    private center(position: Vector3, orientation: Quaternion) {
        return this.mass.fromArray(sprungCenter).applyQuaternion(orientation).add(position)
    }

    delta(time: number,
        pose: { position: Vector3, orientation: Quaternion },
        velocity: number[],
        nearFinish: boolean) {

        const { x, z } = this.center(pose.position, pose.orientation)
        const distance = this.course.at(x, z, nearFinish, velocity)
        if (this.course.backwards || (nearFinish && distance < this.firstSplit)) return
        return time - this.reference.timeAt(distance)
    }

    pose(time: number) {
        if (time < 0 || time > this.duration) return
        const i = bracket(this.times, time)
        const a = this.samples[i], b = this.samples[i + 1]
        const t = (time - a[0]) / (b[0] - a[0])
        this.ghost.position.fromArray(a, 1).lerp(this.position.fromArray(b, 1), t)
        this.ghost.orientation.fromArray(a, 4).slerp(this.orientation.fromArray(b, 4), t)
        return this.ghost
    }
}
