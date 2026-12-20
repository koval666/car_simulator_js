import { convertSmp } from './smp.mjs'
import { heightSampler } from './lap.mjs'

const root = 'references/tracks/Togliatti Ring/content/tracks/togliatti_ring_smp'
const slug = process.argv[2] ?? 'togliatti'
const chicane = slug === 'togliatti-chicane'
if (!chicane && slug !== 'togliatti') throw new Error('Нет профиля ' + slug)
const expected = 'togliatti_ring_smp.kn5,1.kn5,2.kn5,tr_zdanie.kn5,tr_doma.kn5,tr_objects.kn5,' +
    (chicane ? 'chicane.kn5,10.kn5,11.kn5,layout_race.kn5' : 'layout_race.kn5,10.kn5,11.kn5') + ',walls_race.kn5'
const skip = new Set(['PHY', 'groove', 'blend_mask3', 'blend_mask2', 'van_4', 'mat_samara', 'bus2',
    'k_2', 'light_glow', 'mat_kamaz5490', 'Material #714', 'hino', 'servicecar', 'helicopter'])

function readLine(data, lane) {
    const count = data.readUInt32LE(4)
    const fast = lane === 'fast'
    if (data.readUInt32LE() !== 7 || count !== (fast ? chicane ? 2104 : 2101 : 568) ||
        data.readUInt32LE(16 + count * 20) !== count) throw new Error('Проверьте линию ' + lane)
    const points = Array.from({length: count}, (_, i) => ({
        x: data.readFloatLE(16 + i * 20), z: data.readFloatLE(24 + i * 20)
    }))
    // У Race нет payload, а у варианта с шиканой в самой AI записаны нулевые направления.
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

function prepareSections(points, walls) {
    for (const [i, p] of points.entries()) {
        // Точки 170 и 171 проходят по поребрику. Переносим начало обмера внутрь ROAD.
        if (chicane && i >= 168 && i <= 173) {
            const shift = .2 * Math.min(i - 167, 174 - i)
            p.x += p.dz * shift
            p.z -= p.dx * shift
        }
        p.left = p.right = 14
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

function sealRoad(surface, materials) {
    const road = materials.findIndex(m => m.key === 'ROAD')
    const sample = heightSampler(new Float32Array(surface))
    const edges = new Map()
    for (let i = 0; i < surface.length; i += 10) {
        if (surface[i + 9] !== road) continue
        for (let j = 0; j < 9; j += 3) {
            const vertex = offset => surface.slice(i + offset, i + offset + 3)
            const a = vertex(j), b = vertex((j + 3) % 9)
            const key = [a.join(), b.join()].sort().join(':')
            if (edges.has(key)) edges.delete(key)
            else edges.set(key, [a, b, vertex((j + 6) % 9)])
        }
    }

    // Разные шаги триангуляции оставляют узкие разрывы между соседними сетками ROAD.
    for (const [a, b, c] of edges.values()) {
        const dx = b[0] - a[0], dz = b[2] - a[2]
        const length = Math.hypot(dx, dz)
        if (length < .0001) continue
        const side = Math.sign((c[0] - a[0]) * dz - (c[2] - a[2]) * dx)
        const nx = -side * dz / length, nz = side * dx / length
        let width = 0
        for (const t of [.05, .25, .5, .75, .95]) {
            const x = a[0] + t * dx, z = a[2] + t * dz
            const at = d => sample(x + nx * d, z + nz * d, true)
            if (at(.00001) !== undefined || at(.04) !== road) continue
            const y = sample(x + nx * .04, z + nz * .04)
            if (Math.abs(y - a[1] - t * (b[1] - a[1])) > .06) continue
            let d = .0005
            while (d < .04 && at(d) === undefined) d += .0005
            if (at(d) === road) width = Math.max(width, d + .0005)
        }
        if (!width) continue
        const extend = ([x, y, z]) => [x + nx * width, y, z + nz * width]
        const u = extend(a), v = extend(b)
        surface.push(...b, ...a, ...u, road, ...b, ...u, ...v, road)
    }
}

function smoothSections(points) {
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

function wallFace(name, index, values) {
    // В каждой из двух сеток первые 24 грани образуют три ограды, дальше идёт плоская зона срезки.
    if ((name !== '02CHI07' && name !== '02CHI08') || index >= 72) return
    // Верх исходной коллизии на 20 см выше дороги, ниже низа кузова. Видимый ряд шин имеет высоту 82 см.
    const top = Math.max(values[1], values[4], values[7])
    for (let j = 1; j < 9; j += 3) {
        if (values[j] > top - .15) values[j] += .62
    }
    return values
}

function adjustMap(name, data) {
    const scale = {'road_main_d.dds': .61, 'concrete_d.dds': .58, 'grass.dds': .51}[name]
    if (!scale) return
    for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] * scale)
    }
}

await convertSmp({
    root, id: 'togliatti', variant: chicane ? 'race_chicane' : 'race', expected,
    title: chicane ? 'С шиканой' : 'Без шиканы', meters: chicane ? 3261 : 3255, direction: 'anti-clockwise',
    skip, masks: new Set(['line', 'logo2']), transparent: new Set(['fence']), trees: '2.kn5',
    asphaltName: 'road_main', extraAsphalt: ['road_old'], grassNames: ['grass'],
    surfaceKeys: {CUTOFF: 'CUTOUT', CHI: 'SHK'}, wallFace, readLine, prepareSections, adjustMap,
    sealRoad, smoothSections, simplify: .07, maxError: .12
}, slug)
