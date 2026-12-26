import { Ray, Triangle, Vector3 } from 'three'

export function supportSampler(surface, audit) {
    const cells = new Map()
    const cell = value => Math.floor(value / 5)
    const normal = new Vector3()
    const edge = new Vector3()
    for (let i = 0; i < surface.length; i += 10) {
        const [a, b, c] = [i, i + 3, i + 6].map(j => new Vector3().fromArray(surface, j))
        normal.subVectors(b, a).cross(edge.subVectors(c, a)).normalize()
        if (Math.abs(normal.y) < .5) continue
        const face = {a, b, c, material: surface[i + 9], offset: i}
        for (let x = cell(Math.min(a.x, b.x, c.x)); x <= cell(Math.max(a.x, b.x, c.x)); x++) {
            for (let z = cell(Math.min(a.z, b.z, c.z)); z <= cell(Math.max(a.z, b.z, c.z)); z++) {
                const key = x + ',' + z
                if (!cells.has(key)) cells.set(key, [])
                cells.get(key).push(face)
            }
        }
    }
    const ray = new Ray(new Vector3(), new Vector3(0, -1, 0))
    const hit = new Vector3()
    const bary = new Vector3()
    return (x, z) => {
        ray.origin.set(x, 100, z)
        let y = -Infinity
        let top
        let topOffset
        let interior = false
        for (const {a, b, c, material, offset} of cells.get(cell(x) + ',' + cell(z)) ?? []) {
            if (!ray.intersectTriangle(a, b, c, false, hit)) continue
            Triangle.getBarycoord(hit, a, b, c, bary)
            const inside = Math.min(bary.x, bary.y, bary.z) > 1e-6
            if (audit && inside && interior && Math.abs(hit.y - y) <= .0001) audit.coincident++
            if (audit && Number.isFinite(y) && Math.abs(hit.y - y) > .0001) {
                audit.overlaps++
                audit.minGap = Math.min(audit.minGap, Math.abs(hit.y - y))
                if (Math.abs(hit.y - y) < .5) audit.close++
                if (audit.examples.length < 3) audit.examples.push({x, z, y, other: hit.y, top, material})
            }
            if (hit.y > y) {
                interior = inside
                top = material
                topOffset = offset
                y = hit.y
            }
        }
        return top === undefined ? null : {height: y, material: top, offset: topOffset}
    }
}

export function heightSampler(surface, audit) {
    const sample = supportSampler(surface, audit)
    return (x, z, materialOnly = false) => {
        const support = sample(x, z)
        if (materialOnly) return support?.material
        const y = support?.height
        if (!Number.isFinite(y)) throw new Error('Нет покрытия в точке X ' + x + ', Z ' + z)
        if (audit) audit.materials[support.material] = (audit.materials[support.material] ?? 0) + 1
        return y
    }
}

function measureLap(points, height) {
    const path = points.map(p => new Vector3(p.x, height(p.x, p.z), p.z))
    const heights = path.map(p => p.y)
    const minY = Math.min(...heights)
    const maxY = Math.max(...heights)
    let meters = 0
    let samples = 0
    for (let i = 0; i < path.length; i++) {
        const next = (i + 1) % path.length
        meters += path[i].distanceTo(path[next])
        const {x, z, dx, dz, left, right} = points[i]
        const across = Math.ceil((left + right) / .05)
        for (let j = 0; j <= across; j++) {
            const offset = (left + right) * j / across - left
            height(x - dz * offset, z + dx * offset)
            samples++
        }
    }
    return {meters, minY, maxY, elevationRange: maxY - minY, sections: path.length, samples}
}

function timingCourse(points, transforms) {
    const gates = [0, 1, 2].map(index => ['L', 'R'].flatMap(side => {
        const name = 'AC_TIME_' + index + '_' + side
        const node = transforms.find(t => t.name === name && t.active)
        if (!node) throw new Error('Нет отсечки ' + name)
        return [node.world[12], node.world[14]]
    }))
    let previous = -1
    for (const [x, z, endX, endZ] of gates) {
        const dx = endX - x, dz = endZ - z
        const distance = p => (p.x - (x + endX) / 2) ** 2 + (p.z - (z + endZ) / 2) ** 2
        const nearest = points.reduce((best, point, i) => distance(point) < distance(points[best]) ? i : best, 0)
        const point = points[nearest]
        if (nearest <= previous || distance(point) > (dx * dx + dz * dz) / 4 || point.dx * dz <= point.dz * dx) {
            throw new Error('Проверьте расположение и направление AC_TIME относительно линии ИИ')
        }
        previous = nearest
    }

    const corridor = points.flatMap(({x, z, dx, dz, left, right}) =>
        [x + dz * left, z - dx * left, x - dz * right, z + dx * right].map(value => Math.round(value * 1000) / 1000))
    return {gates, corridor}
}

function startPose({world}, height) {
    const x = world[12], z = world[14]
    return {x, y: height(x, z), z, yaw: Math.atan2(-world[8], -world[10])}
}

export function pitStarts(transforms, count, height) {
    const boxes = transforms.filter(t => t.active && /^AC_PIT_\d+$/.test(t.name))
    const starts = new Map(boxes.map(t => [t.name, t]))
    if (!count || boxes.length !== count) throw new Error('Количество AC_PIT не соответствует ui_track.json')
    return Array.from({length: count}, (_, index) => {
        const box = starts.get('AC_PIT_' + index)
        if (!box) throw new Error('Нет AC_PIT_' + index)
        return startPose(box, height)
    })
}

export function prepareLap(output, points, transforms, grid, pit, pitCount, left, right, paintGrid) {
    const audit = {coincident: 0, minGap: Infinity, close: 0, overlaps: 0, examples: [], materials: {}}
    const height = heightSampler(new Float32Array(output.surface), audit)
    const lap = {...measureLap(points, height), audit}
    for (const {x, z} of pit) height(x, z)
    lap.pitSamples = pit.length
    const starts = pitStarts(transforms, pitCount, height)
    const gridStart = startPose(grid, height)
    for (const side of [left, right]) {
        for (let i = 0; i < side.length; i += 2) height(side[i], side[i + 1])
    }
    lap.boundarySamples = (left.length + right.length) / 2
    const course = {...timingCourse(points, transforms), left, right}
    paintGrid?.(output.scene, transforms, height, course.gates)
    return {start: starts[0], gridStart, pitStarts: starts, lap, course}
}
