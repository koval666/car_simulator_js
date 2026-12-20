export function readCenterline(data, lane, expectedCount) {
    const count = data.readUInt32LE(4)
    const fast = lane === 'fast'
    if (data.readUInt32LE() !== 7 || count !== expectedCount ||
        data.readUInt32LE(16 + count * 20) !== count) throw new Error('Проверьте линию ' + lane)
    const points = Array.from({length: count}, (_, i) => ({
        x: data.readFloatLE(16 + i * 20), z: data.readFloatLE(24 + i * 20)
    }))
    for (const [i, p] of points.entries()) {
        const a = points[i - 1] ?? (fast ? points.at(-1) : p)
        const b = points[i + 1] ?? (fast ? points[0] : p)
        const length = Math.hypot(b.x - a.x, b.z - a.z)
        if (!(length > .1 && length < 10)) throw new Error('Разрыв ' + lane + ' у ' + i)
        p.dx = (b.x - a.x) / length
        p.dz = (b.z - a.z) / length
    }
    return points
}

export function limitByWalls(points, walls, maxWidth) {
    for (const p of points) {
        p.left = p.right = maxWidth
        for (let j = 0; j < walls.length; j += 3) {
            const k = j % 9 === 6 ? j - 6 : j + 3
            const x = walls[j] - p.x, z = walls[j + 2] - p.z
            const dx = walls[k] - walls[j], dz = walls[k + 2] - walls[j + 2]
            const span = dx * p.dx + dz * p.dz
            if (Math.abs(span) < 1e-8) continue
            const t = -(x * p.dx + z * p.dz) / span
            if (t < 0 || t > 1) continue
            const offset = (z + t * dz) * p.dx - (x + t * dx) * p.dz
            if (offset < 0) p.left = Math.min(p.left, -offset)
            else p.right = Math.min(p.right, offset)
        }
    }
}

export function smoothSections(points) {
    // На перекрёстках поперечный луч на одно сечение уходит вдоль боковой улицы.
    for (const step of [1, -1]) {
        for (let i = 0; i < 2 * points.length; i++) {
            const j = (step * i + 2 * points.length) % points.length
            const p = points[j], next = points[(j + step + points.length) % points.length]
            for (const side of ['left', 'right']) next[side] = Math.min(next[side], p[side] + .65)
        }
    }
    // Координаты коридора округляются до миллиметра. Оставляем край на стороне ROAD.
    for (const p of points) {
        p.left -= .001
        p.right -= .001
    }
}
