import { MeshoptEncoder } from 'meshoptimizer/encoder'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Box3, Vector3 } from 'three'
import { readKn5 } from './kn5.mjs'
import { measureHairpin } from './hairpin.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'
import { TrackTextures } from './trackTextures.mjs'
import { prepareLap } from './lap.mjs'

const root = 'references/ddm_gts_tsukuba'
const layouts = {
    full: {id: 'tsukuba-full', min: 2000, max: 2100},
    short: {id: 'tsukuba-short', min: 1500, max: 1600}
}
const layout = process.argv[2] ?? 'full'
if (!Object.hasOwn(layouts, layout) || process.argv.length > 3) throw new Error('Укажите full или short')
const settings = layouts[layout]
const tracks = JSON.parse(readFileSync('src/world/tracks/tracks.json', 'utf8'))
const tsukuba = tracks.find(track => track.id === 'tsukuba')
const entry = tsukuba?.configurations.find(item => item.id === settings.id)
if (!entry || !entry.slug || !/^[a-z0-9-]+$/.test(entry.slug) || tracks.some(track =>
    track.configurations.some(other => other !== entry && (other.id === entry.id || other.slug === entry.slug)))) {
    throw new Error('Проверьте идентификатор и каталог ' + settings.id)
}
const title = tsukuba.name + ' ' + entry.name
const target = join('public/tracks', entry.slug)

function readSource(path) {
    try {
        return readFileSync(join(root, path))
    } catch (error) {
        throw new Error('Не удалось прочитать ' + join(root, path) + '. Проверьте комплект ' + title + '. ' + error.code)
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

function readLimit(side) {
    const path = layout + '/data/side_' + side + '.csv'
    const points = readSource(path).toString('utf8').trim().split(/\r?\n/).map(line => line.split(',').map(Number))
    if (points.length < 3) throw new Error('Неполная граница ' + path)
    return points.flatMap(([x, y, z, progress], i) => {
        const next = points[(i + 1) % points.length]
        if (![x, y, z, progress].every(Number.isFinite) || Math.hypot(x - next[0], z - next[2]) > 3 ||
            (i > 0 && progress < points[i - 1][3])) {
            throw new Error('Проверьте границу ' + path + ', строка ' + (i + 1))
        }
        return [x, -z]
    })
}

function readLine() {
    const data = readSource(layout + '/ai/fast_lane.ai')
    const count = data.readUInt32LE(4)
    const extra = 20 + count * 20
    if (data.readUInt32LE() !== 7 || extra + count * 72 > data.length || data.readUInt32LE(extra - 4) !== count) {
        throw new Error('Неверный формат fast_lane.ai')
    }
    const points = Array.from({length: count}, (_, i) => {
        const offset = 16 + i * 20
        const field = k => data.readFloatLE(extra + i * 72 + 4 * k)
        const left = field(5), right = field(6), dx = field(13), dz = field(15)
        if (!(left >= 0 && right >= 0 && left + right < 50 && Math.abs(Math.hypot(dx, dz) - 1) < .01)) {
            throw new Error('Неверная ширина или направление траектории ИИ')
        }
        return {x: data.readFloatLE(offset), z: data.readFloatLE(offset + 8), s: data.readFloatLE(offset + 12), dx, dz, left, right}
    })
    let area = 0
    let meters = 0
    for (let i = 0; i < count; i++) {
        const a = points[i]
        const b = points[(i + 1) % count]
        area += a.x * b.z - b.x * a.z
        meters += Math.hypot(b.x - a.x, b.z - a.z)
    }
    if (!(area > 0 && meters > settings.min && meters < settings.max)) throw new Error('Проверьте масштаб и направление ' + title)
    return {points, meters}
}

const colors = { ROAD: 0x62656a, GRASS: 0x81954d, GRAVEL: 0xb8a381, PITS: 0x797a76 }

const scenery = new Map(Object.entries({
    0xf6f2dc: ['sm_4099', 'sm_3900'],
    0x526939: ['sm_2099'],
    0x726755: ['sm_315', 'sm_318', 'sm_4311', 'sm_4332', 'sm_4664'],
    0x878888: ['sm_255', 'sm_284', 'sm_4197'],
    0x81954d: ['sm_328'],
    0x43768a: ['sm_4204'],
    0x999c97: ['sm_121', 'sm_122', 'sm_294', 'sm_2439', 'sm_2440', 'sm_2443', 'sm_2444', 'sm_4219', 'sm_4221'],
    0x62656a: ['sm_250', 'sm_265', 'sm_274', 'sm_317', 'sm_321', 'sm_322', 'sm_2470', 'sm_4185', 'sm_4235',
        'sm_4355', 'sm_4546'],
    0x514e47: ['sm_275', 'sm_276', 'sm_278', 'sm_313', 'sm_314', 'sm_319', 'sm_4173', 'sm_4174']
}).flatMap(([color, names]) => names.map(name => [name, Number(color)])))

const textured = new Set([
    'sm_1197', 'sm_1286', 'sm_109', 'sm_1379', 'sm_1225', 'sm_1301', 'sm_3769', 'sm_6',
    'sm_140', 'sm_551', 'sm_831', 'sm_851', 'sm_855', 'sm_1894', 'sm_2275', 'sm_2284',
    'sm_3776', 'sm_3777', 'sm_2491', 'sm_1911', 'sm_1910', 'sm_165', 'sm_1914', 'sm_490',
    'sm_1900', 'sm_1912', 'sm_74', 'sm_1913', 'sm_1895', 'sm_1892', 'sm_2431', 'sm_2429',
    'sm_2427', 'sm_2432', 'sm_4553', 'sm_2305', 'sm_2300', 'sm_2304', 'sm_2303', 'sm_2307',
    'sm_2286', 'sm_1603', 'sm_100', 'sm_86', 'sm_87', 'sm_1953', 'sm_1946', 'sm_1868',
    'sm_1867', 'sm_2445', 'sm_32', 'sm_33', 'sm_102', 'sm_5796', 'sm_1997', 'sm_1869',
    'sm_170', 'sm_1951', 'sm_1947', 'sm_1940', 'sm_1943', 'sm_26', 'sm_54', 'sm_55',
    'sm_63', 'sm_68', 'sm_70', 'sm_78', 'sm_128', 'sm_134', 'sm_141', 'sm_235',
    'sm_1584', 'sm_1748', 'sm_1770', 'sm_1774', 'sm_1794', 'sm_1821', 'sm_1828', 'sm_2047',
    'sm_2395', 'sm_2399', 'sm_2410', 'sm_2411', 'sm_2419', 'sm_5799_w', 'Object003_SUB1', 'sm_0',
    'sm_2', 'sm_60', 'sm_64', 'sm_65', 'sm_69', 'sm_93', 'sm_94', 'sm_105',
    'sm_106', 'sm_117', 'sm_118', 'sm_127', 'sm_168', 'sm_172', 'sm_1758', 'sm_1767',
    'sm_1787', 'sm_1801', 'sm_1819', 'sm_1831', 'sm_1854', 'sm_2049', 'sm_2400', 'sm_2408',
    'sm_2417', 'Object003_SUB2', 'Object004', 'sm_148', 'sm_1654', 'sm_1668', 'sm_1670', 'sm_1695',
    'sm_1753', 'sm_1756', 'sm_1785', 'sm_1800', 'sm_1803', 'sm_1818', 'sm_1866', 'sm_1995',
    'sm_2418', 'sm_53', 'sm_62', 'sm_67', 'sm_126', 'sm_149', 'sm_1355', 'sm_1580',
    'sm_1632', 'sm_1752', 'sm_1814', 'sm_1820', 'sm_1870', 'sm_1880', 'sm_1905', 'sm_1970',
    'sm_2281', 'sm_2415', 'sm_2423', 'sm_2424', 'sm_2430', 'sm_2448', 'sm_2449', 'sm_2451',
    'sm_2452', 'sm_2454', 'sm_2455', 'sm_2458', 'sm_2459', 'sm_2460', 'sm_2467', 'sm_44',
    'sm_123', 'sm_2398', 'sm_2414', 'sm_2457', 'sm_2464', 'sm_2480', 'sm_2493', 'sm_1693',
    'sm_1664', 'sm_1666', 'sm_1698', 'sm_1731', '4KERB_kerrb', 'sm_2520', 'sm_5442', 'sm_2478',
    'sm_1945', 'sm_1925', 'sm_1980', 'sm_1871', 'sm_1969', 'sm_1830', 'sm_1772', 'sm_1771',
    'sm_1621', 'sm_1599', 'sm_1555', 'sm_5412', 'sm_1578', 'sm_5788', 'sm_1574', 'sm_2512',
    'sm_2516', 'sm_2514', 'sm_1415', 'sm_1341', 'sm_1981', 'sm_3768', 'sm_1334', 'sm_1335',
    'sm_1338', 'sm_2521', 'sm_1372', 'sm_1331', 'sm_1359', 'sm_2434', 'sm_1993', 'sm_34',
    'sm_1', 'sm_131', 'sm_2463', 'sm_2465', 'sm_2507', 'sm_2508', 'sm_2509', 'sm_2260',
    'sm_2288', 'sm_2252', 'sm_2265', 'sm_2302', 'sm_2359', 'sm_2249', 'sm_2279', 'sm_2270',
    'sm_2479', 'sm_1788', 'sm_1747', 'sm_5281', 'sm_5695', 'sm_1847'
])

if (layout === 'short') {
    textured.add('Object001')
    textured.add('Object002')
}

const translucent = new Set(['244.dds', '205.dds', '256.dds', '195.dds', '487.dds', '859.dds'])

function collectMesh(mesh, materials, output, file) {
    const {name, vertices, indices, active, visible, renderable, lodIn, lodOut, u} = mesh
    const bounds = new Box3().setFromArray(vertices)
    const key = name.match(/^\d+([A-Z]+)/)?.[1]
    const index = materials.findIndex(m => m.key === key)
    const wall = key === 'WALL'
    if (key && !wall && (index < 0 || !(key in colors || key === 'KERB'))) {
        throw new Error('Неизвестная поверхность ' + name)
    }

    const decor = lodIn === 0 ? scenery.get(name) : undefined
    const color = name === '1ROAD_green' ? 0x458e71 : colors[key] ?? decor
    const asphalt = active && visible && renderable && lodIn === 0 && (name === '1ROAD_asp' || name === '1PITS_asp001')
    if (asphalt) output.textures.addAsphalt(mesh)
    if (name === '2GRASS_gras') output.textures.setGroundMaterial(mesh)
    const foliage = file === 'trees.kn5'
    const mapped = active && visible && renderable && lodIn === 0 && (foliage || textured.has(name))
    const blended = mapped && !foliage && translucent.has(mesh.material.textures.txDiffuse)
    const masked = foliage || blended || mesh.material.alphaTest || mesh.material.shader.startsWith('ksPerPixelAT')
    const layer = mapped ? output.textures.register(file, mesh, foliage, masked) : undefined
    const draw = visible && renderable && (color !== undefined || key === 'KERB')
    if (active && (key || draw || mapped)) {
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i], b = indices[i + 1], c = indices[i + 2]
            const xyz = []
            for (const v of [a, b, c]) xyz.push(vertices[v * 3], vertices[v * 3 + 1], vertices[v * 3 + 2])
            if (wall) output.walls.push(...xyz)
            else if (key) output.surface.push(...xyz, index)
            if (asphalt) continue
            if (mapped && !foliage && !key) {
                output.faces.append(blended ? output.blended : output.textures.vertices, mesh, [a, b, c], layer)
                continue
            }
            if (mapped) {
                for (const v of [a, b, c]) {
                    output.textures.vertices.push(vertices[v * 3], vertices[v * 3 + 1], vertices[v * 3 + 2],
                        mesh.uv[v * 2], mesh.uv[v * 2 + 1], layer)
                }
                continue
            }
            if (!draw) continue

            if (name === 'sm_4099' || name === 'sm_3900') {
                for (const j of [1, 4, 7]) xyz[j] += 0.009
            }
            const stripe = Math.floor((Math.max(u[a], u[b], u[c]) + Math.min(u[a], u[b], u[c])) / 2)
            output.scene.push(...xyz, key === 'KERB' ? (stripe % 2 ? 0xcb3737 : 0xfff8eb) : color)
        }
    }
    return {name, active, visible, renderable, lodIn, lodOut, material: mesh.material.name, key, triangles: indices.length / 3, bounds}
}

function convertModel(model, materials, output) {
    const {FILE, POSITION, ROTATION} = model
    if (POSITION !== '0,0,0' || ROTATION !== '0,0,0') throw new Error('Ожидалась нулевая поза модели ' + FILE)
    const data = readSource(FILE)
    const meshes = []
    const bounds = new Box3()
    let triangles = 0
    const info = readKn5(data, mesh => {
        const summary = collectMesh(mesh, materials, output, FILE)
        bounds.union(summary.bounds)
        triangles += summary.triangles
        meshes.push(summary)
    }, {details: true})
    output.textures.collect(info.textureData)
    delete info.textureData
    return {file: FILE, bytes: data.length, ...info, triangles, bounds, meshes}
}

function writeBinary(path, numbers) {
    const data = Buffer.isBuffer(numbers) ? numbers : new Float32Array(numbers)
    writeFileSync(join(target, path), data)
    return {path, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex')}
}

function groundFaceKey(a, b, c) {
    return [a, b, c].map(point => point.map(value => Math.round(value * 10000)).join(',')).sort().join('/')
}

function removeDuplicateFaces(scene, textures) {
    const road = new Set()
    const { asphaltVertices, asphaltIndices } = textures
    const vertex = i => asphaltVertices.slice(i * 8, i * 8 + 3)
    for (let i = 0; i < asphaltIndices.length; i += 3) {
        road.add(groundFaceKey(vertex(asphaltIndices[i]), vertex(asphaltIndices[i + 1]), vertex(asphaltIndices[i + 2])))
    }

    const vertices = new Map()
    const faces = new Map()
    let end = 0
    for (let i = 0; i < scene.length; i += 10) {
        if (scene[i + 9] === colors.GRASS || scene[i + 9] === colors.ROAD || scene[i + 9] === colors.PITS) {
            const key = groundFaceKey(scene.slice(i, i + 3), scene.slice(i + 3, i + 6), scene.slice(i + 6, i + 9))
            if (road.has(key)) continue
        }
        const ids = []
        for (let j = i; j < i + 9; j += 3) {
            const key = scene[j] + ',' + scene[j + 1] + ',' + scene[j + 2]
            if (!vertices.has(key)) vertices.set(key, vertices.size)
            ids.push(vertices.get(key))
        }
        const key = ids.sort().join(',')
        const previous = faces.get(key)
        if (previous !== undefined) {
            if (scene[i + 9] === colors.ROAD) scene[previous + 9] = colors.ROAD
            continue
        }
        faces.set(key, end)
        scene.copyWithin(end, i, i + 10)
        end += 10
    }
    scene.length = end
}

function writeJson(path, value) {
    writeFileSync(join(target, path), JSON.stringify(value, null, 2) + '\n')
}

function convert() {
    const track = JSON.parse(readSource('ui/' + layout + '/ui_track.json'))
    const models = sections('models_' + layout + '.ini')
    const expected = ['ddm_gts_tsukuba.kn5', layout + '.kn5', 'trees.kn5']
    if (models.length !== expected.length || !expected.every((file, i) => models[i].FILE === file)) {
        throw new Error('Ожидались модели ' + title + ' — ' + expected.join(', '))
    }
    const surfaces = sections(layout + '/data/surfaces.ini')
    if (layout === 'short' && !surfaces.some(s => s.KEY === 'GRASS')) {
        const grass = sections('full/data/surfaces.ini').find(s => s.KEY === 'GRASS')
        if (!grass) throw new Error('Не задан материал общей сетки травы Tsukuba')
        surfaces.push(grass)
    }
    const materials = surfaces.map(({KEY, FRICTION}) => ({key: KEY, friction: Number(FRICTION)}))
    if (materials.some(m => !m.key || !(m.friction > 0))) throw new Error('Неверные KEY или FRICTION в surfaces.ini')
    const line = readLine()
    const output = {surface: [], walls: [], scene: [], blended: [], textures: new TrackTextures(), faces: new SceneryFaces()}
    const summary = models.map(model => convertModel(model, materials, output))
    const transforms = summary.flatMap(model => model.transforms)
    const grid = transforms.find(t => t.name === 'AC_START_0')
    const pitBox = transforms.find(t => t.name === 'AC_PIT_0')
    if (!grid || !pitBox || !output.walls.length || !output.surface.length || !output.scene.length) {
        throw new Error('Отсутствует AC_START_0, AC_PIT_0, покрытие, ограждения или сцена')
    }
    const forward = new Vector3().fromArray(grid.world, 8)
    const direction = new Vector3(line.points[1].x - line.points[0].x, 0, line.points[1].z - line.points[0].z).normalize()
    if (track.run !== 'clockwise' || forward.dot(direction) < .99) throw new Error('Стартовая решётка не согласуется с траекторией ИИ')

    const pitLine = readSource(layout + '/ai/pit_lane.ai')
    const pit = Array.from({length: pitLine.readUInt32LE(4)}, (_, i) => ({
        x: pitLine.readFloatLE(16 + 20 * i), z: pitLine.readFloatLE(24 + 20 * i)
    }))
    const left = readLimit('l')
    const right = readLimit('r')
    const pitStart = {world: pitBox.world.slice()}
    const sign32X = -37.715
    const sign31X = -42.215
    pitStart.world[12] = (sign32X + sign31X) / 2
    const {start, gridStart, lap, course} = prepareLap(output, line.points, transforms, grid, pitStart, pit, left, right)
    removeDuplicateFaces(output.scene, output.textures)
    mkdirSync(target, {recursive: true})
    const blendedVertices = output.blended.length / 6
    for (const value of output.blended) output.textures.vertices.push(value)
    const scenery = output.textures.encodeScenery()
    const [wear, grain, normal] = output.textures.asphaltMaps
    const [grass, gravel] = output.textures.groundMaps
    const foliageStart = Array.from(output.textures.layers.values()).findIndex(layer => layer.foliage)
    if (!grass || !gravel || foliageStart < 0) throw new Error('Нет текстур обочин или деревьев')
    const files = {
        surface: writeBinary('surface.bin', output.surface),
        walls: writeBinary('walls.bin', output.walls),
        scene: writeBinary('scene.bin', output.textures.pack(output.scene)),
        wear: writeBinary('wear.jpg', wear),
        grain: writeBinary('grain.jpg', grain),
        normal: writeBinary('normal.jpg', normal),
        grass: writeBinary('grass.jpg', grass),
        gravel: writeBinary('gravel.jpg', gravel),
        high: writeBinary('high.ktx2', scenery.high),
        compact: writeBinary('compact.ktx2', scenery.compact)
    }
    const physicsVersion = createHash('sha256').update(JSON.stringify([files.surface, files.walls, materials])).digest('hex')
    const hairpin = measureHairpin(target, output.surface, materials, line.points, title)
    writeJson('report.json', {track, aiLengthXZ: line.meters, forward, direction, hairpin, lap, gridStart, layers: output.textures.layers.size,
        clippedSceneryFaces: output.faces.clipped, summary})
    const manifest = {id: entry.id, formatVersion: 8, foliageStart, blendedVertices, physicsVersion, start, gridStart, materials, files, course}
    const json = JSON.stringify(manifest, null, 2).replace(/"(corridor|left|right)": \[[^\]]*\]/g,
        (_, key) => '"' + key + '": ' + JSON.stringify(course[key]))
    writeFileSync(join(target, 'manifest.json'), json + '\n')
    console.log('Готово — ' + target)
    console.table(files)
}

try {
    await MeshoptEncoder.ready
    convert()
} catch (error) {
    console.error('Ошибка конвертации ' + title + '. ' + error.message)
    process.exitCode = 1
}
