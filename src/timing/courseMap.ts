import type { Course } from '../world/tracks/course'

export function courseCenters(course: Course) {
    const c = course.corridor
    return Array.from({ length: c.length / 4 }, (_, i) => ({
        x: (c[i * 4] + c[i * 4 + 2]) / 2, z: (c[i * 4 + 1] + c[i * 4 + 3]) / 2
    }))
}

export function courseMap(course: Course, stride = 1) {
    const points = courseCenters(course)
    const xs = points.map(p => p.x), zs = points.map(p => p.z)
    const left = Math.min(...xs), top = Math.min(...zs)
    const width = Math.max(...xs) - left, height = Math.max(...zs) - top
    const scale = Math.max(width, height) / 150
    const pad = 14 * scale
    const viewBox = [left - pad, top - pad, width + pad * 2, height + pad * 2].join(' ')
    const route = points.filter((_, i) => i % stride === 0)
    const path = 'M' + route.map(({ x, z }) => stride === 1 ? x + ' ' + z : Math.round(x) + ' ' + Math.round(z)).join('L') + 'Z'
    return { scale, viewBox, path }
}
