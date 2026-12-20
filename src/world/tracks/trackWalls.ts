import { coupe } from '../../vehicle/coupe'

export type WallDirection = { x: number, z: number }

const cellSize = 8
const reach = Math.hypot(coupe.length, coupe.height, coupe.width) / 2 + .5
const tolerance = .001

function cell(value: number) {
    return Math.floor(value / cellSize)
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

export type WallSegment = NonNullable<ReturnType<typeof segment>>

function matches(a: WallSegment, b: WallSegment) {
    if (a.top < b.bottom || b.top < a.bottom) return false
    if (Math.abs(a.length - b.length) > 2 * tolerance) return false
    const reversed = a.tx * b.tx + a.tz * b.tz < 0
    const start = Math.hypot(a.x - (reversed ? b.endX : b.x), a.z - (reversed ? b.endZ : b.z))
    const end = Math.hypot(a.endX - (reversed ? b.x : b.endX), a.endZ - (reversed ? b.z : b.endZ))
    return start <= tolerance && end <= tolerance
}

export class TrackWalls {
    private readonly rows = new Map<number, Map<number, WallSegment[]>>()

    constructor(data: Float32Array) {
        if (data.length % 9 || !data.every(Number.isFinite)) throw new Error('Повреждены границы трассы')
        for (let i = 0; i < data.length; i += 9) {
            const wall = segment(data, i)
            if (!wall) continue
            const existing = this.near(wall.x, wall.z)?.find(other => matches(wall, other))
            if (existing) {
                existing.top = Math.max(existing.top, wall.top)
                existing.bottom = Math.min(existing.bottom, wall.bottom)
                continue
            }

            this.connect(wall.x, wall.z, wall.tx, wall.tz, wall.atStart)
            this.connect(wall.endX, wall.endZ, -wall.tx, -wall.tz, wall.atEnd)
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
    }

    private connect(x: number,
        z: number,
        tx: number,
        tz: number,
        directions: WallDirection[]) {
        const walls = this.near(x, z)
        if (!walls) return
        for (const other of walls) {
            if (Math.hypot(x - other.x, z - other.z) <= tolerance) {
                other.atStart.push({ x: tx, z: tz })
                directions.push({ x: other.tx, z: other.tz })
            } else if (Math.hypot(x - other.endX, z - other.endZ) <= tolerance) {
                other.atEnd.push({ x: tx, z: tz })
                directions.push({ x: -other.tx, z: -other.tz })
            }
        }
    }

    near(x: number, z: number) {
        return this.rows.get(cell(z))?.get(cell(x))
    }
}
