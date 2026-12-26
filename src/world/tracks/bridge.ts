import type { Course } from './course'

type Point = readonly [number, number, number]
export type BridgeSection = { left: Point, center: Point, right: Point }

const count = 512
const halfWidth = 6

function section(index: number): BridgeSection {
    const t = index * 2 * Math.PI / count
    const x = 100 * Math.sin(t)
    const z = -50 * Math.sin(2 * t)
    const rise = Math.max(0, Math.min(1, .3 - Math.cos(t)))
    const y = 6.5 * rise * rise * (3 - 2 * rise)
    const dx = Math.cos(t)
    const dz = -Math.cos(2 * t)
    const scale = halfWidth / Math.hypot(dx, dz)
    return {
        left: [x + dz * scale, y, z - dx * scale],
        center: [x, y, z],
        right: [x - dz * scale, y, z + dx * scale]
    }
}

function startBeforeCrossing({ center: [x, y, z] }: BridgeSection) {
    return { x, y, z, yaw: Math.atan2(x, z) }
}

export function createBridgeTrack() {
    const sections = Array.from({ length: count }, (_, i) => section(i))
    const course: Course = { gates: [], corridor: [], left: [], right: [] }
    const surface = new Float32Array(count * 20)
    const walls = new Float32Array(count * 36)
    let offset = 0

    function wall(a: Point, b: Point) {
        const topA = [a[0], a[1] + .9, a[2]]
        const topB = [b[0], b[1] + .9, b[2]]
        walls.set([...a, ...b, ...topA, ...topA, ...b, ...topB], offset)
        offset += 18
    }

    for (const [i, { left, right }] of sections.entries()) {
        const next = sections[(i + 1) % count]
        surface.set([...left, ...right, ...next.left, 0, ...next.left, ...right, ...next.right, 0], i * 20)
        wall(left, next.left)
        wall(right, next.right)
        course.left.push(left[0], left[2])
        course.right.push(right[0], right[2])
        course.corridor.push(left[0], left[2], right[0], right[2])
        if (i === 0 || i === 171 || i === 341) course.gates.push([left[0], left[2], right[0], right[2]])
    }

    const pitStarts = Array.from({ length: 16 }, (_, slot) => {
        const crossing = slot % 2 ? count / 2 : count
        const index = crossing - 12 - Math.floor(slot / 2) * 6
        if (slot < 2) return startBeforeCrossing(sections[index])
        const [x, y, z] = sections[index].center
        const [nextX, , nextZ] = sections[index + 1].center
        return { x, y, z, yaw: Math.atan2(x - nextX, z - nextZ) }
    })
    const materials = [{ key: 'ROAD', friction: 1 }]
    return {
        sections,
        start: {
            id: 'bridge', physicsVersion: 'bridge-1',
            start: pitStarts[0], gridStart: pitStarts[1], pitStarts
        },
        geometry: { surface, walls, course, materials, multiLevel: true }
    }
}
