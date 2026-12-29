import { coupe } from '../../vehicle/coupe'
import type { WallDirection, WallSegment, Walls } from '../obstacles'

const cellSize = 8
const tolerance = .001

function cell(value: number) {
    return Math.floor(value / cellSize)
}

function projectPosts(data: Float32Array) {
    const vertex = (i: number) => `${data[i]},${data[i + 1]},${data[i + 2]}`
    const bases = new Map<string, number>()

    // Диагонали соседних панелей с наклонными стойками дают ложные торцы на стыке.
    for (let i = 0; i < data.length; i += 9) {
        let slope = .2
        let top = -1
        let base = -1
        for (let j = i; j < i + 9; j += 3) {
            for (let k = j + 3; k < i + 9; k += 3) {
                const height = data[j + 1] - data[k + 1]
                const offset = Math.hypot(data[j] - data[k], data[j + 2] - data[k + 2])
                if (offset >= slope * Math.abs(height)) continue

                slope = offset / Math.abs(height)
                top = height > 0 ? j : k
                base = height > 0 ? k : j
            }
        }
        if (top < 0) continue

        const key = vertex(top)
        const previous = bases.get(key)
        if (previous === undefined) bases.set(key, base)
        else if (previous >= 0 && vertex(previous) !== vertex(base)) bases.set(key, -1)
    }

    const projected = data.slice()
    for (let i = 0; i < data.length; i += 3) {
        const base = bases.get(vertex(i))
        if (base === undefined || base < 0) continue
        projected[i] = data[base]
        projected[i + 2] = data[base + 2]
    }
    return projected
}

function segment(data: Float32Array, i: number) {
    let a = i
    let b = i
    let length = 0
    for (let j = i; j < i + 9; j += 3) {
        for (let k = j + 3; k < i + 9; k += 3) {
            const distance = Math.hypot(data[j] - data[k], data[j + 2] - data[k + 2])
            if (distance <= length) continue
            a = j
            b = k
            length = distance
        }
    }
    if (length < tolerance) return

    const x = data[a]
    const z = data[a + 2]
    const endX = data[b]
    const endZ = data[b + 2]
    return {
        x, z, endX, endZ, length,
        atStart: [] as WallDirection[],
        atEnd: [] as WallDirection[],
        tx: (endX - x) / length,
        tz: (endZ - z) / length,
        bottom: Math.min(data[i + 1], data[i + 4], data[i + 7]),
        top: Math.max(data[i + 1], data[i + 4], data[i + 7])
    }
}

function matches(a: WallSegment, b: WallSegment) {
    if (a.top < b.bottom || b.top < a.bottom) return false
    if (Math.abs(a.length - b.length) > 2 * tolerance) return false
    const reversed = a.tx * b.tx + a.tz * b.tz < 0
    const start = Math.hypot(a.x - (reversed ? b.endX : b.x), a.z - (reversed ? b.endZ : b.z))
    const end = Math.hypot(a.endX - (reversed ? b.x : b.endX), a.endZ - (reversed ? b.z : b.endZ))
    return start <= tolerance && end <= tolerance
}

function connectOpenEnds(walls: WallSegment[]) {
    const ends = walls.flatMap(wall => [
        { wall, x: wall.x, z: wall.z, tx: wall.tx, tz: wall.tz, directions: wall.atStart },
        { wall, x: wall.endX, z: wall.endZ, tx: -wall.tx, tz: -wall.tz, directions: wall.atEnd }
    ]).filter(end => !end.directions.length).sort((a, b) => a.x - b.x)

    const maxGap = .2
    for (let i = 0; i < ends.length; i++) {
        const a = ends[i]
        for (let j = i + 1; j < ends.length; j++) {
            const b = ends[j]
            if (b.x - a.x > maxGap) break
            if (a.wall === b.wall || a.wall.top < b.wall.bottom || b.wall.top < a.wall.bottom) continue
            if (a.tx * b.tx + a.tz * b.tz > -.99) continue
            const dx = b.x - a.x
            const dz = b.z - a.z
            if (Math.abs(dx * a.tz - dz * a.tx) > .15 || Math.abs(dx * b.tz - dz * b.tx) > .15) continue
            const gap = Math.hypot(dx, dz)
            if (gap > maxGap || 2 * gap >= Math.min(a.wall.length, b.wall.length)) continue

            a.directions.push({ x: b.tx, z: b.tz })
            b.directions.push({ x: a.tx, z: a.tz })
        }
    }
}

export class TrackWalls implements Walls {
    private readonly rows = new Map<number, Map<number, WallSegment[]>>()

    constructor(data: Float32Array) {
        if (data.length % 9 || !data.every(Number.isFinite)) throw new Error('Повреждены границы трассы')
        const segments: WallSegment[] = []
        const reach = Math.hypot(coupe.length, coupe.height, coupe.width) / 2 + .5
        const projected = projectPosts(data)
        for (let i = 0; i < projected.length; i += 9) {
            const wall = segment(projected, i)
            if (!wall) continue
            const existing = this.near(wall.x, wall.z)?.find(other => matches(wall, other))
            if (existing) {
                existing.top = Math.max(existing.top, wall.top)
                existing.bottom = Math.min(existing.bottom, wall.bottom)
                continue
            }

            segments.push(wall)
            const left = cell(Math.min(wall.x, wall.endX) - reach)
            const right = cell(Math.max(wall.x, wall.endX) + reach)
            const first = cell(Math.min(wall.z, wall.endZ) - reach)
            const last = cell(Math.max(wall.z, wall.endZ) + reach)
            for (let z = first; z <= last; z++) {
                let row = this.rows.get(z)
                if (!row) {
                    row = new Map()
                    this.rows.set(z, row)
                }
                for (let x = left; x <= right; x++) {
                    const walls = row.get(x)
                    if (walls) walls.push(wall)
                    else row.set(x, [wall])
                }
            }
        }

        for (const wall of segments) {
            this.connect(wall, wall.x, wall.z, wall.atStart)
            this.connect(wall, wall.endX, wall.endZ, wall.atEnd)
        }
        connectOpenEnds(segments)
    }

    private connect(wall: WallSegment,
        x: number,
        z: number,
        directions: WallDirection[]) {

        const walls = this.near(x, z)
        if (!walls) return
        for (const other of walls) {
            if (other === wall || other.top < wall.bottom || other.bottom > wall.top) continue
            if (Math.hypot(x - other.x, z - other.z) <= tolerance) {
                directions.push({ x: other.tx, z: other.tz })
            } else if (Math.hypot(x - other.endX, z - other.endZ) <= tolerance) {
                directions.push({ x: -other.tx, z: -other.tz })
            }
        }
    }

    near(x: number, z: number) {
        return this.rows.get(cell(z))?.get(cell(x))
    }
}
