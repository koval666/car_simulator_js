import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { KerbReport } from './kerbReport.mjs'
import { readKn5 } from './kn5.mjs'
import { heightSampler, prepareLap } from './lap.mjs'
import { limitByWalls, readCenterline, smoothSections } from './roadSections.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'
import { sections, writePackage } from './trackPackage.mjs'
import { TrackTextures } from './trackTextures.mjs'

const root = process.env.ELRIO_SAMARA_DIR ??
    'C:/Program Files (x86)/Steam/steamapps/common/assettocorsa/content/tracks/elrio_samara'
const read = path => readFileSync(join(root, path))
const file = 'elrio_samara.kn5'
const id = 'elrio-samara'
const target = join('public/tracks', id)
const track = JSON.parse(read('ui/ui_track.json'))
if (track.version !== '0.71' || track.run !== 'anti-clockwise' || Number(track.length) !== 339 ||
    Number(track.pitboxes) !== 8) throw new Error('Ожидается El Rio Samara 0.71 с восемью боксами')

const surfaces = sections(read, 'data/surfaces.ini')
const materials = surfaces.map(({KEY, FRICTION}) => ({
    key: KEY === 'PIT' ? 'PITS' : KEY, friction: Number(FRICTION)
}))
if (materials.map(m => m.key).join() !== 'ROAD,PITS' || materials.some(m => !(m.friction > 0)) ||
    surfaces[0].IS_VALID_TRACK !== '1' || surfaces[1].IS_PITLANE !== '1') {
    throw new Error('Проверьте материалы El Rio Samara')
}

const kerbs = new KerbReport()
const faces = new SceneryFaces(.5)
// В KN5 базовый слой пола занимает 1 ГиБ после декодирования. Мип 2 уже содержит нужные 4096².
const textures = new TrackTextures({wearLevel: 2})
const output = {surface: [], walls: [], scene: [], blended: [], textures}

function addGeometry(mesh, buffer, attribute) {
    const {vertices, indices} = mesh
    for (let i = 0; i < indices.length; i++) {
        const j = indices[i] * 3
        buffer.push(vertices[j], vertices[j + 1], vertices[j + 2])
        if (i % 3 === 2 && attribute !== undefined) buffer.push(attribute)
    }
}

function decorIndices({name, vertices, indices, uv}) {
    if (!/^(Tyres_tires_|Detail_rows_|Detail_lip_)/.test(name)) return indices
    const target = Math.floor(indices.length * .23 / 3) * 3
    const [result] = MeshoptSimplifier.simplifyWithAttributes(new Uint32Array(indices),
        new Float32Array(vertices), 3, uv, 2, [.02, .02], null, target, .02, ['ErrorAbsolute', 'Permissive'])
    return result
}

function collect(mesh) {
    if (!mesh.active) return
    const {name, material} = mesh
    const draw = mesh.visible && mesh.renderable && !mesh.lodIn
    const key = name.match(/^\d+([A-Z]+)/)?.[1]
    kerbs.collect(file, mesh, key, draw, output.surface.length)
    if (key === 'WALL') {
        if (draw) throw new Error('Ожидалась скрытая стена ' + name)
        addGeometry(mesh, output.walls)
        return
    }
    if (key) {
        const index = surfaces.findIndex(s => s.KEY === key)
        if (index < 0 || !draw || material.name !== 'Floor') throw new Error('Проверьте покрытие ' + name)
        addGeometry(mesh, output.surface, index)
        const {txDiffuse, txDetail, txNormalDetail} = material.textures
        textures.addAsphalt(mesh, {txDiffuse, txDetailR: txDetail, txDetailNM: txNormalDetail})
        return
    }
    if (!draw) return
    if (material.name === 'Diffuser') {
        addGeometry(mesh, output.scene, 0xf7f9ff)
        return
    }
    const layer = textures.register(file, mesh, false, false)
    const indices = decorIndices(mesh)
    for (let i = 0; i < indices.length; i += 3) {
        faces.append(textures.vertices, mesh, [indices[i], indices[i + 1], indices[i + 2]], layer)
    }
}

function measureCourse(points) {
    const height = heightSampler(new Float32Array(output.surface))
    limitByWalls(points, output.walls, 3.5)
    for (const p of points) {
        const onRoad = offset => height(p.x - p.dz * offset, p.z + p.dx * offset, true) === 0
        if (!onRoad(0)) throw new Error('Линия ИИ вне ROAD у X ' + p.x)
        for (const side of ['left', 'right']) {
            const sign = side === 'left' ? -1 : 1
            let width = 0
            while (width < p[side]) {
                const next = Math.min(width + .05, p[side])
                if (!onRoad(sign * next)) break
                width = next
            }
            if (width < 1) throw new Error('Проверьте ширину у X ' + p.x)
            p[side] = width
        }
    }
    smoothSections(points)
}

await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])
const {transforms, textureData} = readKn5(read(file), collect, {details: true})
const grid = transforms.find(t => t.active && t.name === 'AC_START_0')
if (!grid || !output.walls.length || !output.scene.length) throw new Error('Проверьте состав ' + file)
console.log('Треугольников окружения', textures.vertices.length / 18)

const points = readCenterline(read('ai/fast_lane.ai'), 'fast', 753)
const pit = readCenterline(read('ai/pit_lane.ai'), 'pit', 141)
measureCourse(points)
const left = points.flatMap(p => [p.x + p.dz * p.left, p.z - p.dx * p.left])
const right = points.flatMap(p => [p.x - p.dz * p.right, p.z + p.dx * p.right])
const result = prepareLap(output, points, transforms, grid, pit, Number(track.pitboxes), left, right)
result.course.validSurfaces = ['ROAD']
if (Math.abs(result.lap.meters - Number(track.length)) > 1) throw new Error('Проверьте длину круга')
console.log(result.lap, result.start)

// Формат v8 требует обе карты обочин даже в закрытом зале без травы и гравия.
textures.groundNames = ['BandGreen.dds', 'Foil.dds']
textures.collect(textureData)
const files = writePackage(target, id, output, materials, result)
const report = {
    lap: result.lap, clipped: faces.clipped,
    kerbs: kerbs.measure(target, materials, result.course, files.surface.sha256)
}
writeFileSync(join(target, 'report.json'), JSON.stringify(report, null, 2))
console.table(files)
