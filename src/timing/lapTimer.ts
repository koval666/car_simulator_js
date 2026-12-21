import type { Course, Gate } from '../world/tracks/course'
import { Vector3 } from 'three'
import type { Dynamics } from '../physics/dynamics'
import type { TrackSurface } from '../world/tracks/trackSurface'

type Point = { x: number, z: number }

function crossing([x, z, endX, endZ]: Gate, a: Point, b: Point) {
    const dx = endX - x
    const dz = endZ - z
    const before = (a.x - x) * dz - (a.z - z) * dx
    const after = (b.x - x) * dz - (b.z - z) * dx
    if ((before < 0) === (after < 0)) return

    const t = before / (before - after)
    const along = (a.x + t * (b.x - a.x) - x) * dx + (a.z + t * (b.z - a.z) - z) * dz
    if (along >= 0 && along <= dx * dx + dz * dz) return { t, forward: after > before }
}

type Edge = { x: number, z: number, endX: number, endZ: number }

class TrackLimits {
    private readonly rows = new Map<number, Edge[]>()

    constructor(course: Course) {
        for (const side of [course.left, course.right]) {
            for (let i = 0; i < side.length; i += 2) {
                const next = (i + 2) % side.length
                const edge = { x: side[i], z: side[i + 1], endX: side[next], endZ: side[next + 1] }
                const last = Math.floor(Math.max(edge.z, edge.endZ))
                for (let row = Math.floor(Math.min(edge.z, edge.endZ)); row <= last; row++) {
                    const edges = this.rows.get(row)
                    if (edges) edges.push(edge)
                    else this.rows.set(row, [edge])
                }
            }
        }
    }

    contains(point: Point) {
        const edges = this.rows.get(Math.floor(point.z))
        if (!edges) return false

        let inside = false
        for (const { x, z, endX, endZ } of edges) {
            if (point.z < Math.min(z, endZ) || point.z > Math.max(z, endZ)) continue
            if (z === endZ) {
                if (point.x >= Math.min(x, endX) && point.x <= Math.max(x, endX)) return true
                continue
            }
            const at = x + (point.z - z) * (endX - x) / (endZ - z)
            if (Math.abs(at - point.x) < 1e-8) return true
            if ((z > point.z) !== (endZ > point.z) && at > point.x) inside = !inside
        }
        return inside
    }
}

export type LapEvent =
    | { lap: number, gate: 0 | 1 | 2 | 3, time: number }
    | { lap: number, invalid: string }

export type LapResult = {
    lap: number
    sectors: number[]
    time?: number
    invalid: string
    improved: boolean
}

export class LapTimer {
    private readonly gates: Gate[]
    private readonly previous: Point
    private readonly hub = new Vector3()
    private readonly limits?: TrackLimits
    private readonly validSurfaces?: string[]
    private start = 0
    private results?: LapResult[]
    private best?: number
    private split = 0
    private sectors: number[] = []
    private lap = 0
    private nextLap = 1
    private invalid = ''

    constructor(course: Course,
        private readonly surface: TrackSurface,
        position: Point,
        private readonly report?: (event: LapEvent) => void) {

        this.gates = course.gates
        this.validSurfaces = course.validSurfaces
        if (!this.validSurfaces) this.limits = new TrackLimits(course)
        this.previous = { x: position.x, z: position.z }
    }

    countOutsideWheels(car: Dynamics) {
        let outside = 0
        let pits = 0
        for (const wheel of car.wheels) {
            const point = wheel.patch.load > 0 ? wheel.patch.pressureCenter
                : this.hub.copy(wheel.arm).applyQuaternion(car.orientation).add(car.center)
            if (this.limits?.contains(point)) continue
            const key = this.surface.materialAt(point.x, point.z)
            if (key && this.validSurfaces?.includes(key)) continue
            outside++
            if (key === 'PITS') pits++
        }
        return { outside, pits }
    }

    private checkCourse(car: Dynamics) {
        const { outside, pits } = this.countOutsideWheels(car)
        if (pits >= 3) return 'Пит-лейн'
        return outside >= 3 ? 'Срезка' : ''
    }

    private get canCompare() {
        return this.lap > 0 && (!this.invalid || this.invalid === 'Срезка')
    }

    invalidate(reason: string) {
        if (!this.lap || !reason) return
        if (!this.invalid) this.report?.({ lap: this.lap, invalid: reason })
        this.invalid = reason
    }

    private passGate(index: number, time: number, car: Dynamics) {
        if (index !== 0) {
            if (!this.canCompare) return
            if (index !== this.sectors.length + 1) {
                this.invalidate('Пропуск сектора')
                return
            }
            this.sectors.push(time - this.split)
            this.split = time
            if (!this.invalid && (index === 1 || index === 2)) this.report?.({ lap: this.lap, gate: index, time })
            return
        }

        const crossingReason = this.checkCourse(car)
        let improved = false
        if (this.lap > 0) {
            if (!this.invalid && this.sectors.length !== 2) this.invalidate('Пропуск сектора')
            const invalid = this.invalid
            const duration = invalid ? undefined : time - this.start
            if (duration !== undefined) {
                this.sectors.push(time - this.split)
                improved = duration < (this.best ?? Infinity)
                if (improved) this.best = duration
                this.report?.({ lap: this.lap, gate: 3, time })
            }
            this.results ??= []
            this.results.push({ lap: this.lap, sectors: this.sectors, time: duration, invalid, improved })
        }
        this.start = this.split = time
        this.sectors = []
        this.lap = crossingReason === 'Пит-лейн' ? 0 : this.nextLap++
        this.invalid = ''
        if (this.lap) {
            this.report?.({ lap: this.lap, gate: 0, time })
            if (crossingReason) this.invalidate(crossingReason)
        }
        return { time, improved }
    }

    step(car: Dynamics, elapsed: number, dt: number) {
        let finish
        const position = car.center
        if (this.lap > 0 && !this.invalid) {
            const reason = this.checkCourse(car)
            if (reason) this.invalidate(reason)
        }
        for (let i = 0; i < this.gates.length; i++) {
            const hit = crossing(this.gates[i], this.previous, position)
            if (!hit) continue
            if (hit.forward) finish = this.passGate(i, elapsed + hit.t * dt, car) ?? finish
            else this.invalidate('Против хода')
        }
        this.previous.x = position.x
        this.previous.z = position.z
        return finish
    }

    takeResults() {
        const results = this.results
        this.results = undefined
        return results
    }

    snapshot(elapsed: number) {
        return {
            lap: this.lap, current: elapsed - this.start,
            best: this.best, invalid: this.invalid, canCompare: this.canCompare,
            sectors: this.sectors.slice()
        }
    }
}
