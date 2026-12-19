import type { TrackSurface } from './trackSurface'

type Point = { x: number, z: number }
type Gate = [number, number, number, number]
export type Course = { gates: Gate[], corridor: number[] }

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

function onSection(data: number[], index: number, point: Point) {
    const next = (index + 4) % data.length
    const edge = (a: number, b: number) =>
        (data[b] - data[a]) * (point.z - data[a + 1]) - (data[b + 1] - data[a + 1]) * (point.x - data[a])
    const right = index + 2
    const end = next + 2
    if (edge(index, end) <= 0) return edge(index, next) >= 0 && edge(next, end) >= 0
    return edge(end, right) >= 0 && edge(right, index) >= 0
}

export class LapTimer {
    private readonly previous: Point
    private section = -1
    private start?: number
    private last?: number
    private best?: number
    private split = 0
    private sectors: number[] = []
    private previousSectors: number[] = []
    private lap = 0
    private invalid = ''

    constructor(private readonly course: Course,
        private readonly surface: TrackSurface,
        position: Point) {

        this.previous = { x: position.x, z: position.z }
    }

    private checkCourse(point: Point) {
        const key = this.surface.materialAt(point.x, point.z)
        if (key === 'PITS') return 'Пит-лейн'
        if (key !== 'ROAD' && key !== 'KERB' && key !== 'CURB') return 'Вне трассы'

        const { corridor } = this.course
        if (this.section < 0) {
            for (let i = 0; i < corridor.length; i += 4) {
                if (onSection(corridor, i, point)) {
                    this.section = i
                    return ''
                }
            }
        } else {
            for (let offset = -12; offset <= 12; offset += 4) {
                const i = (this.section + offset + corridor.length) % corridor.length
                if (onSection(corridor, i, point)) {
                    this.section = i
                    return ''
                }
            }
        }
        return 'Срезка'
    }

    private passGate(index: number, time: number, point: Point) {
        if (index === 0) {
            this.section = -1
            const reason = this.checkCourse(point)
            if (reason) {
                this.invalid = reason
                return
            }

            if (this.start !== undefined && !this.invalid && this.sectors.length === 2) {
                this.last = time - this.start
                this.best = Math.min(this.best ?? Infinity, this.last)
                this.previousSectors = [...this.sectors, time - this.split]
            }
            this.start = this.split = time
            this.sectors = []
            this.invalid = ''
            this.lap++
        } else if (this.start !== undefined && !this.invalid) {
            if (index !== this.sectors.length + 1) {
                this.invalid = 'Пропуск сектора'
                return
            }
            this.sectors.push(time - this.split)
            this.split = time
        }
    }

    step(position: Point, elapsed: number, dt: number) {
        if (this.start !== undefined && !this.invalid) this.invalid = this.checkCourse(position)
        for (let i = 0; i < this.course.gates.length; i++) {
            const hit = crossing(this.course.gates[i], this.previous, position)
            if (!hit) continue
            if (hit.forward) this.passGate(i, elapsed + hit.t * dt, position)
            else if (this.start !== undefined) this.invalid = 'Против хода'
        }
        this.previous.x = position.x
        this.previous.z = position.z
    }

    snapshot(elapsed: number) {
        return {
            lap: this.lap, current: this.start === undefined ? 0 : elapsed - this.start,
            last: this.last, best: this.best, invalid: this.invalid,
            sectors: this.sectors.slice(), previousSectors: this.previousSectors
        }
    }
}
