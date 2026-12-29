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

function closeKerbSeams(surface) {
    const kerb = materials.findIndex(m => m.key === 'KERB')
    const sample = supportSampler(surface)
    const edges = new Map()
    for (let i = 0; i < surface.length; i += 10) {
        if (surface[i + 9] !== kerb) continue
        for (let j = 0; j < 9; j += 3) {
            const points = [0, 3, 6].map(step => {
                const offset = i + (j + step) % 9
                return surface.slice(offset, offset + 3)
            })
            const key = points.slice(0, 2).map(([x, , z]) => x + ',' + z).sort().join(':')
            if (edges.has(key)) edges.delete(key)
            else edges.set(key, points)
        }
    }

    // У полотна и травы контур местами идёт по хорде вдоль нескольких плит.
    // Опускаем дно шва ниже обеих кромок, чтобы оно не вытеснило соседнее покрытие.
    for (const [[x, y, z], [bx, by, bz], [cx, , cz]] of edges.values()) {
        const dx = bx - x, dz = bz - z
        const length = Math.hypot(dx, dz)
        if (length < .0001) continue
        const sign = (cx - x) * dz > (cz - z) * dx ? -1 : 1
        const nx = sign * dz / length, nz = -sign * dx / length
        const count = Math.ceil(length / .04)
        for (let j = 0; j < count; j++) {
            const t = (j + .5) / count
            const at = d => sample(x + t * dx + nx * d, z + t * dz + nz * d)
            if (at(.0002)) continue
            let width = .002
            while (width <= .08 && !at(width)) width += .002
            const other = at(width)
            if (!other) continue
            const floor = Math.min(y + t * (by - y), other.height) - .002
            const point = (u, d) => [x + u * dx + nx * d, floor, z + u * dz + nz * d]
            const a = point(j / count, 0), b = point((j + 1) / count, 0)
            const c = point(j / count, width + .003), d = point((j + 1) / count, width + .003)
            surface.push(...a, ...b, ...c, kerb, ...c, ...b, ...d, kerb)
        }
    }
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
