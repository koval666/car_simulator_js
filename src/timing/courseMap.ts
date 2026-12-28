import type { Course } from '../world/tracks/course'

export function courseCenters(course: Course) {
    const c = course.corridor
    return Array.from({ length: c.length / 4 }, (_, i) => ({
        x: (c[i * 4] + c[i * 4 + 2]) / 2, z: (c[i * 4 + 1] + c[i * 4 + 3]) / 2
    }))
}

function routePath(points: ReturnType<typeof courseCenters>, corridor: number[]) {
    const count = Math.min(points.length, 480)
    let length = 0
    let totalWidth = 0
    for (let i = 0; i < points.length; i++) {
        const next = points[(i + 1) % points.length]
        length += Math.hypot(next.x - points[i].x, next.z - points[i].z)
        const j = i * 4
        totalWidth += Math.hypot(corridor[j] - corridor[j + 2], corridor[j + 1] - corridor[j + 3])
    }

    const step = points.length / count
    const halfWidthInSamples = totalWidth / (2 * length)
    const radius = Math.min(points.length / 2, Math.max(1, step / 2, halfWidthInSamples))
    const route = Array.from({ length: count }, (_, i) => {
        const center = i * step
        let x = 0
        let z = 0
        let weight = 0
        for (let j = Math.ceil(center - radius); j <= center + radius; j++) {
            const point = points[(j + points.length) % points.length]
            const w = radius - Math.abs(j - center)
            x += point.x * w
            z += point.z * w
            weight += w
        }
        return { x: x / weight, z: z / weight }
    })

    const pair = (x: number, z: number) => Math.round(x * 100) / 100 + ' ' + Math.round(z * 100) / 100
    const midpoint = (i: number) => {
        const a = route[i], b = route[(i + 1) % count]
        return pair((a.x + b.x) / 2, (a.z + b.z) / 2)
    }
    return 'M' + midpoint(count - 1) + route.map(({ x, z }, i) => 'Q' + pair(x, z) + ' ' + midpoint(i)).join('') + 'Z'
}

export function courseMap(course: Course) {
    const points = courseCenters(course)
    const xs = points.map(p => p.x), zs = points.map(p => p.z)
    const left = Math.min(...xs), top = Math.min(...zs)
    const width = Math.max(...xs) - left, height = Math.max(...zs) - top
    const scale = Math.max(width, height) / 150
    const pad = 14 * scale
    const viewBox = [left - pad, top - pad, width + pad * 2, height + pad * 2].join(' ')
    return { scale, viewBox, path: routePath(points, course.corridor) }
}
