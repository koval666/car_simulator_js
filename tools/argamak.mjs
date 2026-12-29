import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { addDecor } from './argamakDecor.mjs'
import { prepareArgamakLap } from './argamakRoute.mjs'
import { KerbReport } from './kerbReport.mjs'
import { readKn5 } from './kn5.mjs'
import { supportSampler } from './lap.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'
import { sections, writePackage } from './trackPackage.mjs'
import { TrackTextures } from './trackTextures.mjs'

const root = process.env.ARGAMAK_DIR ??
    'C:/Program Files (x86)/Steam/steamapps/common/assettocorsa/content/tracks/argamak'
const read = path => readFileSync(join(root, path))
const id = 'argamak'
const target = join('public/tracks', id)
const track = JSON.parse(read('ui/ui_track.json'))
const models = sections(read, 'models.ini')
const file = 'argamak.kn5'
if (track.name !== 'Argamak' || track.length !== '1600m' || track.run !== 'counterclockwise' ||
    Number(track.pitboxes) !== 26 || models.length !== 1 || models[0].FILE !== file ||
    models[0].POSITION !== '0,0,0' || models[0].ROTATION !== '0,0,0') {
    throw new Error('Ожидается кольцо Argamak 2025 с 26 боксами')
}

const surfaces = sections(read, 'data/surfaces.ini')
const materials = ['ROAD', 'PITS', 'KERB'].map(key => {
    const entry = surfaces.find(s => s.KEY === key)
    if (entry?.IS_VALID_TRACK !== '1' || !(Number(entry.FRICTION) > 0)) {
        throw new Error('Проверьте покрытие ' + key)
    }
    return {key, friction: Number(entry.FRICTION)}
})
// В моде есть физическая сетка травы без записи в INI. Берём сцепление травы Tsukuba.
materials.push({key: 'GRASS', friction: .6})

const kerbs = new KerbReport()
const faces = new SceneryFaces(1)
const textures = new TrackTextures()
const output = {surface: [], walls: [], scene: [], blended: [], textures}
const decor = []

function appendTriangles({vertices, indices}, buffer, attribute) {
    for (let i = 0; i < indices.length; i++) {
        const j = indices[i] * 3
        buffer.push(vertices[j], vertices[j + 1], vertices[j + 2])
        if (i % 3 === 2 && attribute !== undefined) buffer.push(attribute)
    }
}

function collect(mesh) {
    if (!mesh.active) return
    const {name, material} = mesh
    const key = name.match(/^1([a-z]+)_/i)?.[1].toUpperCase()
    const draw = mesh.visible && mesh.renderable && !mesh.lodIn
    kerbs.collect(file, mesh, key, draw, output.surface.length)
    if (key === 'WALL') appendTriangles(mesh, output.walls)
    else if (key) {
        const index = materials.findIndex(m => m.key === key)
        if (index < 0) throw new Error('Неизвестная поверхность ' + name)
        appendTriangles(mesh, output.surface, index)
    }

    if (!draw || name.startsWith('AC_')) return
    if (material.name === 'grass2') {
        appendTriangles(mesh, output.scene, 0x81954d)
        const {txDetailG, txDetailR} = material.textures
        textures.groundNames = [txDetailG, txDetailR]
    } else if (material.name === 'Material #44' || material.name === 'Material #7793') {
        textures.addAsphalt(mesh)
    } else decor.push(mesh)
}

function supportKerbGrooves(surface) {
    // На крутых боковинах рифления TrackSurface отбрасывает грани с уклоном более 60°.
    // Под такими прорезями оставляем опору на уровне дна, сохраняя исходные гребни.
    const sample = supportSampler(surface)
    const kerb = materials.findIndex(m => m.key === 'KERB')
    const length = surface.length
    for (let i = 0; i < length; i += 10) {
        if (surface[i + 9] !== kerb) continue
        const [x, y, z, bx, by, bz, cx, cy, cz] = surface.slice(i, i + 9)
        if (sample((x + bx + cx) / 3, (z + bz + cz) / 3)) continue
        const floor = Math.min(y, by, cy)
        surface.push(x, floor, z, bx, floor, bz, cx, floor, cz, kerb)
    }
}

// Шаг сетки точно представим в Float32, включая общие рёбра соседних ячеек.
const tileSize = 1 / 16
const cell = value => Math.floor(value / tileSize)

function kerbTiles(surface, kerb) {
    const columns = new Map()
    const margin = .08
    for (let i = 0; i < surface.length; i += 10) {
        if (surface[i + 9] !== kerb) continue
        const [x, , z, bx, , bz, cx, , cz] = surface.slice(i, i + 9)
        for (let a = cell(Math.min(x, bx, cx) - margin); a <= cell(Math.max(x, bx, cx) + margin); a++) {
            if (!columns.has(a)) columns.set(a, new Map())
            const column = columns.get(a)
            for (let b = cell(Math.min(z, bz, cz) - margin); b <= cell(Math.max(z, bz, cz) + margin); b++) {
                if (!column.has(b)) {
                    const u = a * tileSize, v = b * tileSize
                    const square = [[u, v], [u + tileSize, v], [u + tileSize, v + tileSize], [u, v + tileSize]]
                    column.set(b, {square, uncovered: [square], floor: Infinity})
                }
            }
        }
    }

    return columns
}

function subtractSupport(surface, columns) {
    for (let i = 0; i < surface.length; i += 10) {
        const [x, y, z, bx, by, bz, cx, cy, cz] = surface.slice(i, i + 9)
        const det = (bx - x) * (cz - z) - (bz - z) * (cx - x)
        if (Math.abs(det) < 1e-10) continue
        const sx = ((by - y) * (cz - z) - (bz - z) * (cy - y)) / det
        const sz = ((bx - x) * (cy - y) - (by - y) * (cx - x)) / det
        if (sx * sx + sz * sz > 3) continue
        const face = [[x, z], [bx, bz], [cx, cz]]
        if (det < 0) face.reverse()
        const from = cell(Math.min(z, bz, cz)), to = cell(Math.max(z, bz, cz))
        for (let a = cell(Math.min(x, bx, cx)); a <= cell(Math.max(x, bx, cx)); a++) {
            const column = columns.get(a)
            if (!column) continue
            for (const [b, tile] of column) {
                if (b < from || b > to || !tile.uncovered.length) continue
                const overlap = clipToFace(tile.square, face)
                if (!overlap.length) continue
                for (const [u, v] of overlap) {
                    tile.floor = Math.min(tile.floor, y + sx * (u - x) + sz * (v - z))
                }
                const remaining = []
                for (const polygon of tile.uncovered) clipToFace(polygon, face, remaining)
                tile.uncovered = remaining
            }
        }
    }
}

function closeKerbSeams(surface) {
    const kerb = materials.findIndex(m => m.key === 'KERB')
    const columns = kerbTiles(surface, kerb)
    subtractSupport(surface, columns)

    // При округлении узких обрезков до Float32 стык может снова раскрыться.
    // Дно целой ячейки ниже всех пересекающих её граней и доступно только в просвете.
    for (const [a, column] of columns) {
        for (const [b, {uncovered, floor}] of column) {
            if (!uncovered.length) continue
            if (!Number.isFinite(floor)) throw new Error('Нет кромки для опоры у поребрика ' + a + ', ' + b)
            const x = a * tileSize, z = b * tileSize, y = floor - .001
            const u = x + tileSize, v = z + tileSize
            surface.push(x, y, z, u, y, z, x, y, v, kerb, x, y, v, u, y, z, u, y, v, kerb)
        }
    }
}

function clipToFace(polygon, face, outside) {
    for (let i = 0; i < 3; i++) {
        const [x, z] = face[i], [bx, bz] = face[(i + 1) % 3]
        const distance = ([u, v]) => (bx - x) * (v - z) - (bz - z) * (u - x)
        const keep = [], cut = []
        for (let j = 0; j < polygon.length; j++) {
            const p = polygon[j], q = polygon[(j + 1) % polygon.length]
            const d = distance(p), e = distance(q)
            if (d <= 0) keep.push(p)
            if (d >= 0) cut.push(p)
            if (d * e < 0) {
                const t = d / (d - e)
                const hit = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]
                keep.push(hit)
                cut.push(hit)
            }
        }
        if (outside && keep.length >= 3 && polygonArea(keep) > 1e-12) outside.push(keep)
        if (cut.length < 3) return []
        polygon = cut
    }
    return polygon
}

function polygonArea(points) {
    const [x, z] = points[0]
    let area = 0
    for (let i = 2; i < points.length; i++) {
        const [ax, az] = points[i - 1], [bx, bz] = points[i]
        area += (ax - x) * (bz - z) - (az - z) * (bx - x)
    }
    return Math.abs(area) / 2
}

await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])
const {transforms, textureData} = readKn5(read(file), collect, {details: true})
supportKerbGrooves(output.surface)
closeKerbSeams(output.surface)
const result = prepareArgamakLap(read, output, transforms, materials, Number(track.pitboxes))
console.log(result.lap, result.start)
addDecor(decor, output, faces)
console.log('Треугольников окружения', (textures.vertices.length + output.blended.length) / 18)
textures.collect(textureData)
const files = writePackage(target, id, output, materials, result)
const report = {
    lap: result.lap, clipped: faces.clipped,
    kerbs: kerbs.measure(target, materials, result.course, files.surface.sha256)
}
writeFileSync(join(target, 'report.json'), JSON.stringify(report, null, 2))
console.table(files)
