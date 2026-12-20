import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { readKn5 } from './kn5.mjs'
import { heightSampler, prepareLap } from './lap.mjs'
import { sections, writePackage } from './trackPackage.mjs'
import { TrackTextures } from './trackTextures.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'

const root = 'references/tracks/kazan_ring/content/tracks/kazan_ring'
const profiles = {
    kazan: ['race', 'Race', 'layout_race.kn5,kazan_ring.kn5,1.kn5,2.kn5,4.kn5,3.kn5'],
    'kazan-winter': ['winter', 'Winter', 'layout_race.kn5,layout_winter.kn5,1_w.kn5,2.kn5,4.kn5,snow.kn5'],
    'kazan-drift': ['drift', 'Drift', 'layout_drift.kn5,kazan_ring.kn5,1.kn5'],
    'kazan-drift-winter': ['drift_winter', 'Drift Winter', 'layout_drift.kn5,layout_winter.kn5,1_w.kn5,snow.kn5']
}
const slug = process.argv[2] ?? 'kazan'
if (!Object.hasOwn(profiles, slug)) throw new Error('Нет профиля ' + slug)
const [variant, title, expected] = profiles[slug]
const layout = 'layout_' + variant
const winter = variant.endsWith('winter')
const drift = variant.startsWith('drift')
const target = join('public/tracks', slug)
const read = path => readFileSync(join(root, path))
const models = sections(read, 'models_' + layout + '.ini')
if (models.map(m => m.FILE).join() !== expected) {
    throw new Error('Проверьте набор моделей Казани')
}
const surfaces = sections(read, layout + '/data/surfaces.ini')
const winterGrip = {
    ROAD: .35, PITS: .35, KERB: .24, CONCRETE: .3, CUTOUT: .3, GRASS: .28, SAND: .28, SNOW: .28
}
const materials = surfaces.map(({KEY, FRICTION}) => ({
    key: KEY === 'SAND' ? 'GRAVEL' : KEY,
    friction: winter ? winterGrip[KEY] : Number(FRICTION)
}))
const validSurfaces = surfaces.filter(s => s.IS_VALID_TRACK === '1' && s.KEY !== 'PITS').map(s => s.KEY)
if (validSurfaces.join() !== 'ROAD' || materials.some(m => !m.key || !(m.friction > 0))) {
    throw new Error('Проверьте поверхности Казани')
}

function trajectory(lane) {
    const path = layout + '/ai/' + lane + '_lane'
    const data = read(path + '.ai')
    const payload = inflateSync(read(path + '_payloads.bin'))
    const count = data.readUInt32LE(4)
    const extra = 20 + count * 20
    if (data.readUInt32LE() !== 7 || count < 3 || payload.length !== 4 + count * 84 ||
        payload.readUInt32LE() !== count || data.readUInt32LE(extra - 4) !== count) {
        throw new Error('Проверьте формат ' + path)
    }
    return Array.from({length: count}, (_, i) => {
        const field = index => payload.readFloatLE(4 + i * 84 + index * 4)
        const x = data.readFloatLE(16 + i * 20), z = data.readFloatLE(24 + i * 20)
        const dx = field(9), dz = field(11), length = Math.hypot(dx, dz)
        const left = field(2), right = field(3)
        if (!(length > .98 && length < 1.01 && Number.isFinite(x + z)) ||
            (lane === 'fast' && (!(left > 0 && right > 0 && left + right < (drift ? 110 : 40)) ||
            left !== data.readFloatLE(extra + 72 * i + 20) || right !== data.readFloatLE(extra + 72 * i + 24)))) {
            throw new Error('Неверное сечение ' + path + ' ' + i)
        }
        return {x, z, dx: dx / length, dz: dz / length, left, right}
    })
}

const skip = new Set(['PHY', 'PHY.001', 'light_glow', 'groove', 'blend_gd', 'blend_snow', 'blend_gravel', 'blend_grass',
    'van_4', 'hino', 'mat_kamaz5490', 'helicopter', 'Material #714', 'Props_pitlane', 'DRIVER_Suit', 'Pannello_Skin_00'])
const masks = new Set(['line', 'line2', 'marks', 'logo2', 'tab', 'flag_2'])
const transparent = new Set(['fence', 'fence_b', 'glass_t', 'box_windows', 'set'])

function adjustMap(name, data) {
    const factors = {
        'road_main_d.dds': [.59, .62, .64],
        'asphalt.dds': [.59, .57, .59],
        'env_spec_a.dds': [.54, .54, .54],
        'road_winter.dds': [.41, .4, .4],
        'grass.dds': [.55, .56, .44]
    }[name]
    if (!factors) return
    for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] * factors[j])
    }
}

function collect(mesh, file, output) {
    if (!mesh.active) return
    const {vertices, material, name} = mesh
    let {indices} = mesh
    const key = name.match(/^\d+([A-Z]+)/)?.[1]
    const index = surfaces.findIndex(s => s.KEY === key)
    if (key && key !== 'WALL' && index < 0) throw new Error('Неизвестная поверхность ' + name)
    const draw = mesh.visible && mesh.renderable && !mesh.lodIn && !skip.has(material.name)
    const asphalt = draw && material.name === 'road_main'
    const snow = winter && ['grass', 'Background', 'snow', 'sand'].includes(material.name)
    const color = snow ? 0xd8e2ec : ['grass', 'Background'].includes(material.name) ? 0x81954d : material.name === 'sand' ? 0xb8a381 : undefined
    if (asphalt && winter) {
        const {txDiffuse, txDetail, txNormalDetail} = material.textures
        output.textures.addAsphalt(mesh, {txDiffuse, txDetailR: txDetail, txDetailNM: txNormalDetail})
    } else if (asphalt) output.textures.addAsphalt(mesh)
    if (material.name === 'grass') output.textures.groundNames[0] = material.textures.txDetailG
    if (material.name === 'sand') output.textures.groundNames[1] = material.textures.txDetail
    const foliage = material.shader === 'ksTree' || material.name === 'treeline'
    const blended = transparent.has(material.name)
    const marking = masks.has(material.name)
    const mapped = draw && !asphalt && color === undefined
    const masked = foliage || blended || marking || material.alphaTest || material.shader.startsWith('ksPerPixelAT')
    const layer = mapped ? output.textures.register(file, mesh, foliage, masked) : undefined
    if (!draw && !key) return
    if (!key && mapped && !foliage && !marking && !blended && indices.length > 900) {
        const target = Math.floor(indices.length * .2 / 3) * 3
        const [simplified] = MeshoptSimplifier.simplifyWithAttributes(new Uint32Array(indices),
            new Float32Array(vertices), 3, mesh.uv, 2, [.02, .02], null, target, .035,
            ['ErrorAbsolute', 'Permissive'])
        indices = simplified
    }
    for (let i = 0; i < indices.length; i += 3) {
        const face = [indices[i], indices[i + 1], indices[i + 2]]
        if (key || color !== undefined) {
            const values = []
            for (const v of face) values.push(vertices[3 * v], vertices[3 * v + 1], vertices[3 * v + 2])
            if (key === 'WALL') output.walls.push(...values)
            else if (key) output.surface.push(...values, index)
            if (draw && color !== undefined) output.scene.push(...values, color)
        }
        if (!mapped) continue
        const buffer = blended ? output.blended : output.textures.vertices
        if (!key && !foliage && !marking) {
            output.faces.append(buffer, mesh, face, layer)
            continue
        }
        for (const v of face) {
            buffer.push(vertices[3 * v], vertices[3 * v + 1] + (marking ? .009 : 0), vertices[3 * v + 2],
                mesh.uv[2 * v], mesh.uv[2 * v + 1], layer)
        }
    }
}

function measureLimits(points, surface) {
    const sample = heightSampler(new Float32Array(surface))
    const valid = (p, offset) => {
        const index = sample(p.x - p.dz * offset, p.z + p.dx * offset, true)
        return validSurfaces.includes(materials[index]?.key)
    }
    function width(point, sign) {
        let inside = 0
        const limit = drift ? 18 : sign < 0 ? point.left : point.right
        while (inside < limit + .2 && valid(point, sign * (inside + .05))) inside += .05
        if (inside > limit + .15) return limit
        if (!inside) throw new Error('Проверьте край дороги у X ' + point.x)
        let outside = inside + .05
        for (let i = 0; i < 8; i++) {
            const middle = (inside + outside) / 2
            if (valid(point, sign * middle)) inside = middle
            else outside = middle
        }
        return inside
    }
    for (const p of points) {
        if (drift && (!valid(p, -.1) || !valid(p, .1))) {
            const offset = [-1, 1].find(d => valid(p, d) && valid(p, d - .1) && valid(p, d + .1))
            if (!offset) throw new Error('Проверьте сечение дрифта у X ' + p.x)
            p.x -= p.dz * offset
            p.z += p.dx * offset
        }
        if (!valid(p, 0)) throw new Error('Линия ИИ вне дороги у X ' + p.x)
        p.left = width(p, -1)
        p.right = width(p, 1)
    }
}

function start(transforms, name, line) {
    const node = transforms.find(t => t.name === name && t.active)
    if (!node) throw new Error('Нет ' + name)
    const {world} = node
    const distance = p => Math.hypot(p.x - world[12], p.z - world[14])
    const point = line.reduce((a, b) => distance(a) < distance(b) ? a : b)
    if (distance(point) > 20 || point.dx * world[8] + point.dz * world[10] < .95) throw new Error('Проверьте ' + name)
    return node
}

await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])
const track = JSON.parse(read('ui/' + layout + '/ui_track.json'))
const points = trajectory('fast')
const pit = drift ? [] : trajectory('pit')
const output = {surface: [], walls: [], scene: [], blended: [], textures: new TrackTextures({asphaltLimit: 2048, adjustMap}), faces: new SceneryFaces()}
const transforms = []
// В пакете v8 все текстуры после foliageStart считаются листвой.
const ordered = models.filter(m => m !== models[2]).concat(models[2])
for (const {FILE, POSITION, ROTATION} of ordered) {
    if (POSITION !== '0,0,0' || ROTATION !== '0,0,0') throw new Error('Ненулевая поза ' + FILE)
    console.log(FILE)
    const info = readKn5(read(FILE), mesh => collect(mesh, FILE, output), {details: true})
    transforms.push(...info.transforms)
    output.textures.collect(info.textureData)
}
const grid = start(transforms, 'AC_START_0', points)
const box = start(transforms, 'AC_PIT_0', drift ? points : pit)
measureLimits(points, output.surface)
const left = points.flatMap(p => [p.x + p.dz * p.left, p.z - p.dx * p.left])
const right = points.flatMap(p => [p.x - p.dz * p.right, p.z + p.dx * p.right])
const result = prepareLap(output, points, transforms, grid, box, pit, left, right)
result.course.validSurfaces = validSurfaces
console.log(result.lap, result.start)
if (!(result.lap.meters > 3400 && result.lap.meters < 3500 && track.run === 'anti-clockwise' && output.walls.length)) {
    throw new Error('Проверьте длину, направление и ограждения')
}
const catalog = JSON.parse(readFileSync('src/world/tracks/tracks.json', 'utf8'))
const entry = catalog.find(t => t.id === 'kazan')?.configurations.find(c => c.slug === slug)
if (!entry || entry.name !== title || entry.length !== Number(track.length)) throw new Error('Проверьте каталог Казани')
const files = writePackage(target, entry.id, output, materials, result)
writeFileSync(join(target, 'report.json'), JSON.stringify({lap: result.lap, clipped: output.faces.clipped}, null, 2))
console.table(files)
