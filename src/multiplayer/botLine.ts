import { TrackLimits } from '../timing/lapTimer'
import { bodyGeometry } from '../vehicle/bodyGeometry'
import { isKart, vehicles } from '../vehicle/catalog'
import type { VehicleProfile } from '../vehicle/profile'
import { allowsVehicle } from '../world/tracks/access'
import type { Course } from '../world/tracks/course'
import type { TrackSurface } from '../world/tracks/trackSurface'

const botVehicles = vehicles.filter(vehicle => !isKart(vehicle.id))

export function botVehiclesForTrack(slug: string) {
    return botVehicles.filter(vehicle => allowsVehicle(slug, vehicle.id))
}

export function allowsBotVehicle(slug: string, vehicleId: string) {
    return botVehiclesForTrack(slug).some(vehicle => vehicle.id === vehicleId)
}

export const botTracks = [
    'tsukuba', 'tsukuba-short', 'kazan', 'moscow', 'moscow-race', 'moscow-sprint',
    'togliatti', 'togliatti-chicane', 'sochi', 'sochi-short'
].filter(slug => botVehiclesForTrack(slug).length > 0)

export async function loadBotLine(slug: string) {
    if (!botTracks.includes(slug)) throw new Error('Для этой трассы нет траектории AI')
    const response = await fetch(new URL(`./lines/${slug}.bin`, import.meta.url))
    if (!response.ok) throw new Error('Не удалось загрузить траекторию AI')
    const data = new Float32Array(await response.arrayBuffer())
    if (data.length < 16 || data.length % 4 || !data.every(Number.isFinite)) {
        throw new Error('Повреждена траектория AI')
    }
    return data
}

type Node = {
    x: number, z: number, y: number, distance: number, speed: number, yaw: number
}

function gap(a: Node, b: Node) {
    return Math.hypot(b.x - a.x, b.z - a.z)
}

function preparePath(data: Float32Array, corridor: number[]) {
    if (corridor.length !== data.length) throw new Error('Траектория AI не соответствует трассе')
    const count = data.length / 4
    const corrections = Array.from({ length: count }, (_, i) => {
        const offset = i * 4
        const dx = corridor[offset + 2] - corridor[offset]
        const dz = corridor[offset + 3] - corridor[offset + 1]
        const width = Math.hypot(dx, dz)
        const left = ((data[offset] - corridor[offset]) * dx + (data[offset + 2] - corridor[offset + 1]) * dz) / width
        const shift = Math.max(0, 1.45 - left) - Math.max(0, 1.45 - (width - left))
        return { x: shift * dx / width, z: shift * dz / width }
    })
    const nodes = Array.from({ length: count }, (_, i) => {
        let x = data[4 * i]
        let z = data[4 * i + 2]
        for (let j = -4; j <= 4; j++) {
            const delta = corrections[(i + j + count) % count]
            const weight = (5 - Math.abs(j)) / 25
            x += delta.x * weight
            z += delta.z * weight
        }
        return { x, z, y: data[4 * i + 1], distance: 0, speed: data[4 * i + 3], yaw: 0 }
    })
    let length = 0
    for (const [i, node] of nodes.entries()) {
        const a = nodes[(i + count - 3) % count]
        const b = nodes[(i + 3) % count]
        const bend = (node.x - a.x) * (b.z - node.z) - (node.z - a.z) * (b.x - node.x)
        const curvature = 2 * Math.abs(bend) / (gap(a, node) * gap(node, b) * gap(a, b))
        const segment = gap(node, nodes[(i + 1) % count])
        if (!(segment > .01 && segment < 10 && node.speed > 0 && Number.isFinite(curvature))) {
            throw new Error('Разрыв траектории AI')
        }
        node.distance = length
        length += segment
        node.yaw = Math.atan2(a.x - b.x, a.z - b.z)
        node.speed = Math.min(54, 4 + .78 * node.speed, Math.sqrt(8.7 / Math.max(.001, curvature)))
    }
    for (let i = 2 * count - 1; i >= 0; i--) {
        const node = nodes[i % count]
        const next = nodes[(i + 1) % count]
        node.speed = Math.min(node.speed, Math.sqrt(next.speed ** 2 + 2 * 7 * gap(node, next)))
    }
    return { length, nodes }
}

export class BotLine {
    readonly length: number
    readonly geometry: ReturnType<typeof bodyGeometry>
    private readonly nodes: Node[]
    private readonly limits?: TrackLimits

    constructor(data: Float32Array,
        readonly course: Course,
        private readonly surface: TrackSurface,
        readonly vehicle: VehicleProfile) {

        if (isKart(vehicle.id)) throw new Error('В заезде с AI нельзя использовать карт')
        this.geometry = bodyGeometry(vehicle)
        const path = preparePath(data, course.corridor)
        this.length = path.length
        this.nodes = path.nodes
        if (!course.validSurfaces) this.limits = new TrackLimits(course)
    }

    sample(distance: number) {
        const { nodes, length } = this
        const s = (distance % length + length) % length
        let first = 0
        let last = nodes.length
        while (last - first > 1) {
            const mid = (first + last) >> 1
            if (nodes[mid].distance <= s) first = mid
            else last = mid
        }
        const a = nodes[first]
        const b = nodes[last] ?? nodes[0]
        const fraction = (s - a.distance) / ((b.distance || length) - a.distance)
        const angle = b.yaw - a.yaw
        const turn = Math.atan2(Math.sin(angle), Math.cos(angle))
        return {
            x: a.x + (b.x - a.x) * fraction,
            z: a.z + (b.z - a.z) * fraction,
            y: a.y + (b.y - a.y) * fraction,
            yaw: a.yaw + turn * fraction,
            curvature: turn / ((b.distance || length) - a.distance),
            speed: a.speed + (b.speed - a.speed) * fraction
        }
    }

    support(x: number, z: number, yaw: number, reference: number) {
        const sin = Math.sin(yaw)
        const cos = Math.cos(yaw)
        const { body, front, rear } = this.vehicle
        const { hubs, sprungCenter } = this.geometry
        const heights = []
        let outside = 0
        for (const [right, , hubZ] of hubs) {
            const back = hubZ - sprungCenter[2]
            const px = x + cos * right + sin * back
            const pz = z - sin * right + cos * back
            const height = this.surface.heightAt(px, pz, reference)
            if (!Number.isFinite(height) || Math.abs(height - reference) > 1) return
            heights.push(height)
            if (this.limits ? !this.limits.contains({ x: px, z: pz })
                : !this.course.validSurfaces!.includes(this.surface.materialAt(px, pz) ?? '')) outside++
        }
        const [fl, fr, rl, rr] = heights
        const slope = (fl + fr - rl - rr) / (2 * body.wheelbase)
        return {
            outside: outside >= 3,
            y: (fl + fr + rl + rr) / 4 - slope * sprungCenter[2] + sprungCenter[1],
            pitch: Math.atan(slope),
            roll: Math.atan((fr + rr - fl - rl) / (front.track + rear.track))
        }
    }

    touchesWall(x: number, z: number, yaw: number, y: number) {
        const walls = this.surface.walls?.near(x, z)
        if (!walls) return false

        const sin = Math.sin(yaw)
        const cos = Math.cos(yaw)
        const { body } = this.vehicle
        const { sprungCenter } = this.geometry
        const halfLength = body.length / 2
        const halfWidth = body.width / 2
        const bottom = y - sprungCenter[1]
        for (const wall of walls) {
            if (wall.bottom > bottom + body.height || wall.top < bottom) continue
            const dx = (wall.x + wall.endX) / 2 - x
            const dz = (wall.z + wall.endZ) / 2 - z
            const right = wall.tx * cos - wall.tz * sin
            const back = wall.tx * sin + wall.tz * cos
            if (Math.abs(dx * cos - dz * sin) > halfWidth + Math.abs(right) * wall.length / 2 ||
                Math.abs(dx * sin + dz * cos) > halfLength + Math.abs(back) * wall.length / 2) continue
            if (Math.abs(dx * wall.tz - dz * wall.tx) <= halfLength * Math.abs(right) + halfWidth * Math.abs(back)) return true
        }
        return false
    }
}
