import { heightSampler, prepareLap } from './lap.mjs'
import { limitByWalls, readCenterline, smoothSections } from './roadSections.mjs'

function measureSections(data, output, road) {
    const points = readCenterline(data, 'fast', 1003)
    const extra = 20 + points.length * 20
    const height = heightSampler(new Float32Array(output.surface))
    limitByWalls(points, output.walls, 14)
    for (const [i, p] of points.entries()) {
        if (height(p.x, p.z, true) !== road) throw new Error('Линия Argamak вне ROAD у сечения ' + i)
        for (const side of ['left', 'right']) {
            const sign = side === 'left' ? -1 : 1
            const ai = data.readFloatLE(extra + i * 72 + (side === 'left' ? 20 : 24))
            const limit = Math.min(ai, p[side])
            let width = 0
            while (width < limit) {
                const next = Math.min(width + .05, limit)
                if (height(p.x - sign * p.dz * next, p.z + sign * p.dx * next, true) !== road) break
                width = next
            }
            if (width < .6) throw new Error('Проверьте ширину Argamak у сечения ' + i)
            p[side] = width
        }
    }
    smoothSections(points)
    return points
}

export function prepareArgamakLap(read, output, transforms, materials, pitboxes) {
    const grid = transforms.find(t => t.active && t.name === 'AC_START_0')
    const road = materials.findIndex(m => m.key === 'ROAD')
    if (!grid || road < 0) throw new Error('Проверьте стартовую решётку и покрытие Argamak')

    const points = measureSections(read('ai/fast_lane.ai'), output, road)
    const pit = readCenterline(read('ai/pit_lane.ai'), 'pit', 262)
    const left = points.flatMap(p => [p.x + p.dz * p.left, p.z - p.dx * p.left])
    const right = points.flatMap(p => [p.x - p.dz * p.right, p.z + p.dx * p.right])

    // Финиш пересекает замыкающий отрезок ближе к последней точке. Для проверки порядка
    // отсечек начинаем с неё, а в пакете сохраняем нумерацию fast_lane.ai.
    const fromFinish = [points.at(-1), ...points.slice(0, -1)]
    const result = prepareLap(output, fromFinish, transforms, grid, pit, pitboxes, left, right)
    const {corridor} = result.course
    corridor.push(...corridor.splice(0, 4))
    result.course.validSurfaces = ['ROAD', 'KERB']
    return result
}
