import { runnerImport } from 'vite'

const {module: {TrackWalls}} = await runnerImport('./src/world/tracks/trackWalls.ts', {configFile: false})

export function inspectWalls(id, data) {
    const walls = new TrackWalls(data)
    const segments = new Set()
    for (let i = 0; i < data.length; i += 3) {
        for (const wall of walls.near(data[i], data[i + 2]) ?? []) segments.add(wall)
    }

    let ends = 0
    const review = []
    for (const wall of segments) {
        if (!wall.atStart.length) inspectEnd(wall, wall.x, wall.z)
        if (!wall.atEnd.length) inspectEnd(wall, wall.endX, wall.endZ)
    }
    console.log(id, 'секций', segments.size, 'свободных торцов', ends, 'проверить', review.length)
    if (review.length) console.table(review)

    function inspectEnd(wall, x, z) {
        ends++
        let nearest = .25
        for (const other of walls.near(x, z)) {
            if (wall === other || wall.top <= other.bottom || wall.bottom >= other.top) continue
            if (Math.abs(wall.tx * other.tx + wall.tz * other.tz) < .98) continue

            const dx = x - other.x
            const dz = z - other.z
            const along = Math.max(0, Math.min(other.length, dx * other.tx + dz * other.tz))
            nearest = Math.min(nearest, Math.hypot(dx - along * other.tx, dz - along * other.tz))
        }
        if (nearest < .25) review.push({x: x.toFixed(3), z: z.toFixed(3), 'до секции, мм': Math.round(nearest * 1000)})
    }
}
