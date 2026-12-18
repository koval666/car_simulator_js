import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Box3, Vector3 } from 'three'
import { readKn5 } from './kn5.mjs'
import { measureHairpin } from './hairpin.mjs'

const root = 'references/ddm_gts_tsukuba'
const target = 'public/tracks/tsukuba'

function readSource(path) {
    try {
        return readFileSync(join(root, path))
    } catch (error) {
        throw new Error('Не удалось прочитать ' + join(root, path) + '. Проверьте комплект Tsukuba Full. ' + error.code)
    }
}

function sections(path) {
    const lines = readSource(path).toString('utf8').split(/\r?\n/)
    const entries = []
    for (const line of lines) {
        if (line.startsWith('[')) entries.push({})
        const pair = line.match(/^(\w+)\s*=\s*([^;]*)/)
        if (pair) entries.at(-1)[pair[1]] = pair[2].trim()
    }
    if (!entries.length) throw new Error('Нет записей в ' + path)
    return entries
}

function readLine() {
    const data = readSource('full/ai/fast_lane.ai')
    const count = data.readUInt32LE(4)
    if (data.readUInt32LE() !== 7 || count * 20 + 16 > data.length) throw new Error('Неверный формат fast_lane.ai')
    const points = Array.from({length: count}, (_, i) => {
        const offset = 16 + i * 20
        return {x: data.readFloatLE(offset), z: data.readFloatLE(offset + 8), s: data.readFloatLE(offset + 12)}
    })
    let area = 0
    let meters = 0
    for (let i = 0; i < count; i++) {
        const a = points[i]
        const b = points[(i + 1) % count]
        area += a.x * b.z - b.x * a.z
        meters += Math.hypot(b.x - a.x, b.z - a.z)
    }
    if (!(area > 0 && meters > 2000 && meters < 2100)) throw new Error('Проверьте масштаб и направление Tsukuba Full')
    return {points, meters}
}

const colors = { ROAD: 0x62656a, GRASS: 0x81954d, GRAVEL: 0xb8a381, PITS: 0x797a76 }

const scenery = new Map(Object.entries({
    0xf6f2dc: ['sm_4099', 'sm_3900'],
    0xd1d5d4: ['sm_1197', 'sm_1286', 'sm_109', 'sm_1379', 'sm_1225'],
    0xa1afb3: ['sm_1158', 'sm_1136', 'sm_964', 'sm_4955', 'sm_922', 'sm_831'],
    0x38434c: ['sm_1911', 'sm_1910', 'sm_165', 'sm_1914', 'sm_7', 'sm_490'],
    0xaeb6ba: ['sm_1900', 'sm_1912', 'sm_74', 'sm_1913', 'sm_1895', 'sm_1892'],
    0x456c82: ['sm_2431', 'sm_2429', 'sm_2427', 'sm_2432', 'sm_2433'],
    0xe17a40: ['sm_4553', 'sm_2305', 'sm_2300']
}).flatMap(([color, names]) => names.map(name => [name, Number(color)])))

function collectMesh(mesh, materials, output) {
    const {name, vertices, indices, active, visible, renderable, u} = mesh
    const bounds = new Box3().setFromArray(vertices)
    const key = name.match(/^\d+([A-Z]+)/)?.[1]
    const index = materials.findIndex(m => m.key === key)
    const wall = key === 'WALL'
    if (key && !wall && (index < 0 || !(key in colors || key === 'KERB'))) {
        throw new Error('Неизвестная поверхность ' + name)
    }

    const color = name === '1ROAD_green' ? 0x458e71 : colors[key] ?? scenery.get(name)
    const draw = visible && renderable && (color !== undefined || key === 'KERB')
    if (active && (key || draw)) {
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i], b = indices[i + 1], c = indices[i + 2]
            const x = (vertices[3 * a] + vertices[3 * b] + vertices[3 * c]) / 3
            const z = (vertices[3 * a + 2] + vertices[3 * b + 2] + vertices[3 * c + 2]) / 3
            if (!key && Math.hypot(x + 233, z + 76) > 135) continue
            const xyz = []
            for (const v of [a, b, c]) xyz.push(vertices[v * 3], vertices[v * 3 + 1], vertices[v * 3 + 2])
            if (wall) output.walls.push(...xyz)
            else if (key) output.surface.push(...xyz, index)
            if (!draw) continue

            if (name === 'sm_4099' || name === 'sm_3900') {
                for (const j of [1, 4, 7]) xyz[j] += 0.009
            }
            const stripe = Math.floor((Math.max(u[a], u[b], u[c]) + Math.min(u[a], u[b], u[c])) / 2)
            output.scene.push(...xyz, key === 'KERB' ? (stripe % 2 ? 0xcb3737 : 0xfff8eb) : color)
        }
    }
    return {name, active, visible, renderable, material: mesh.material.name, key, triangles: indices.length / 3, bounds}
}

function convertModel(model, materials, output) {
    const {FILE, POSITION, ROTATION} = model
    if (POSITION !== '0,0,0' || ROTATION !== '0,0,0') throw new Error('Ожидалась нулевая поза модели ' + FILE)
    const data = readSource(FILE)
    const meshes = []
    const bounds = new Box3()
    let triangles = 0
    const info = readKn5(data, mesh => {
        const summary = collectMesh(mesh, materials, output)
        bounds.union(summary.bounds)
        triangles += summary.triangles
        meshes.push(summary)
    })
    return {file: FILE, bytes: data.length, ...info, triangles, bounds, meshes}
}

function writeBinary(path, numbers) {
    const data = new Float32Array(numbers)
    writeFileSync(join(target, path), data)
    return {path, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex')}
}

function writeJson(path, value) {
    writeFileSync(join(target, path), JSON.stringify(value, null, 2) + '\n')
}

function convert() {
    const track = JSON.parse(readSource('ui/full/ui_track.json'))
    const models = sections('models_full.ini')
    const expected = ['ddm_gts_tsukuba.kn5', 'full.kn5', 'trees.kn5']
    if (models.length !== expected.length || !expected.every(file => models.some(m => m.FILE === file))) {
        throw new Error('Ожидались модели Full в models_full.ini — ' + expected.join(', '))
    }
    const materials = sections('full/data/surfaces.ini').map(({KEY, FRICTION}) => ({key: KEY, friction: Number(FRICTION)}))
    if (materials.some(m => !m.key || !(m.friction > 0))) throw new Error('Неверные KEY или FRICTION в surfaces.ini')
    const line = readLine()
    const output = {surface: [], walls: [], scene: []}
    const summary = models.map(model => convertModel(model, materials, output))
    const grid = summary.flatMap(model => model.transforms).find(t => t.name === 'AC_START_0')
    if (!grid || !output.walls.length || !output.surface.length || !output.scene.length) {
        throw new Error('Отсутствует AC_START_0, покрытие, ограждения или сцена')
    }
    const forward = new Vector3().fromArray(grid.world, 8)
    const direction = new Vector3(line.points[1].x - line.points[0].x, 0, line.points[1].z - line.points[0].z).normalize()
    if (track.run !== 'clockwise' || forward.dot(direction) < .99) throw new Error('Стартовая решётка не согласуется с траекторией ИИ')

    mkdirSync(target, {recursive: true})
    const files = {
        surface: writeBinary('surface.bin', output.surface),
        walls: writeBinary('walls.bin', output.walls),
        scene: writeBinary('scene.bin', output.scene)
    }
    const physicsVersion = createHash('sha256').update(JSON.stringify([files.surface, files.walls, materials])).digest('hex')
    const hairpin = measureHairpin(target, output.surface, materials, line.points)
    const {start} = hairpin
    writeJson('report.json', {track, aiLengthXZ: line.meters, forward, direction, hairpin, summary})
    writeJson('manifest.json', {id: 'tsukuba-full', formatVersion: 1, physicsVersion, start, materials, files})
    console.log('Готово — ' + target)
    console.table(files)
}

try {
    convert()
} catch (error) {
    console.error('Ошибка конвертации Tsukuba Full. ' + error.message)
    process.exitCode = 1
}
