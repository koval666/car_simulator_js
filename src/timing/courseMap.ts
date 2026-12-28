import type { Course } from '../world/tracks/course'

export function courseCenters(course: Course) {
    const c = course.corridor
    return Array.from({ length: c.length / 4 }, (_, i) => ({
        x: (c[i * 4] + c[i * 4 + 2]) / 2, z: (c[i * 4 + 1] + c[i * 4 + 3]) / 2
    }))
}

function routePath(points: ReturnType<typeof courseCenters>) {
    const count = Math.min(points.length, 480)
    const route = Array.from({ length: count }, (_, i) => {
        const start = Math.floor(i * points.length / count)
        const end = Math.floor((i + 1) * points.length / count)
        let x = 0
        let z = 0
        for (let j = start; j < end; j++) {
            x += points[j].x
            z += points[j].z
        }
        return { x: x / (end - start), z: z / (end - start) }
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
    return { scale, viewBox, path: routePath(points) }
}
