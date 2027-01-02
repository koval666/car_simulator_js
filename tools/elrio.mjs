import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { PNG } from 'pngjs'
import { KerbReport } from './kerbReport.mjs'
import { readKn5 } from './kn5.mjs'
import { heightSampler, prepareLap } from './lap.mjs'
import { limitByWalls, readCenterline, smoothSections } from './roadSections.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'
import { sections, writePackage } from './trackPackage.mjs'
import { decode, encodeTextureArray, TrackTextures } from './trackTextures.mjs'

const root = process.env.ELRIO_SAMARA_DIR ??
    'C:/Program Files (x86)/Steam/steamapps/common/assettocorsa/content/tracks/elrio_samara'
const read = path => readFileSync(join(root, path))
const file = 'elrio_samara.kn5'
const id = 'elrio-samara'
const target = join('public/tracks', id)
const track = JSON.parse(read('ui/ui_track.json'))
if (track.version !== '0.129' || track.run !== 'anti-clockwise' || Number(track.length) !== 339 ||
    Number(track.pitboxes) !== 8) throw new Error('Ожидается El Rio Samara 0.129 с восемью боксами')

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
const columnLayers = new Map()
const bannerWidth = 4096
const bannerHeight = 256
const banners = new Map([
    ['Banner0.dds', {layer: 0, width: bannerWidth, rows: 1}],
    ['Banner1.dds', {layer: 1, width: bannerWidth, rows: 1}],
    ['Banner2.dds', {layer: 2, width: 2048, rows: 1}],
    ['HallFacade.dds', {layer: 3, width: bannerWidth, rows: 4}]
])
// В KN5 базовый слой пола занимает 1 ГиБ после декодирования. Мип 2 уже содержит нужные 4096².
const textures = new TrackTextures({wearLevel: 2, adjustMap: reduceFloorGlare})
const output = {surface: [], walls: [], scene: [], blended: [], textures}

function reduceFloorGlare(name, data) {
    if (name !== 'Floor.dds') return
    const size = 4096
    if (data.length !== size * size * 4) throw new Error('Проверьте разрешение карты пола El Rio')

    const stride = size + 1
    const sums = new Uint32Array(stride * stride)
    for (let y = 0; y < size; y++) {
        let row = 0
        for (let x = 0; x < size; x++) {
            row += Math.min(150, data[(y * size + x) * 4 + 1])
            sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row
        }
    }

    // На фотограмметрии светлеют целые участки бетона. Окно шире линии разметки, поэтому краску отличаем от фона по контрасту и цвету.
    const radius = 96
    const maxBackground = 102
    for (let y = 0; y < size; y++) {
        const top = Math.max(0, y - radius), bottom = Math.min(size, y + radius)
        for (let x = 0; x < size; x++) {
            const left = Math.max(0, x - radius), right = Math.min(size, x + radius)
            const total = sums[bottom * stride + right] - sums[bottom * stride + left]
                - sums[top * stride + right] + sums[top * stride + left]
            const background = total / ((right - left) * (bottom - top))
            if (background <= maxBackground) continue

            const i = (y * size + x) * 4
            const r = data[i], g = data[i + 1], b = data[i + 2]
            const white = (g - background - 12) / 30
            const yellow = (Math.min(r, g) - b - 6) / 20
            const paint = Math.min(1, Math.max(0, white, yellow))
            const factor = 1 - (1 - paint) * (background - maxBackground) / background
            data[i] = Math.round(r * factor)
            data[i + 1] = Math.round(g * factor)
            data[i + 2] = Math.round(b * factor)
        }
    }
}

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

function ceilingLights({vertices, indices}) {
    const segments = []
    let height = 0
    for (let i = 0; i < indices.length; i += 6) {
        const corners = [...new Set(indices.slice(i, i + 6))].map(index => index * 3)
        if (corners.length !== 4) throw new Error('Проверьте форму рассеивателя')
        const [a, b, c, d] = corners.sort((u, v) => vertices[u] - vertices[v])
        const midpoint = (u, v) => Number(((vertices[u] + vertices[v]) / 2).toFixed(3))
        const x = midpoint(a, b), z = midpoint(a + 2, b + 2)
        const endX = midpoint(c, d), endZ = midpoint(c + 2, d + 2)
        if (endX - x < 1 || Math.abs(endZ - z) > .1) throw new Error('Проверьте направление лампы')
        segments.push([x, z, endX, endZ])
        height += vertices[a + 1]
    }
    if (segments.length !== 67) throw new Error('Проверьте количество ламп в зале')
    return {height: Number((height / segments.length).toFixed(3)), segments}
}

function addColumn(mesh, original) {
    const {vertices, indices} = mesh
    if (columnLayers.size !== 3) throw new Error('Не найдены материалы колонн')
    const plaster = columnLayers.get(42)
    const base = mesh.name === 'Detail_Column93' ? plaster : original
    const uv = mesh.uv.slice()
    const column = {...mesh, uv}
    for (let i = 0; i < indices.length; i += 3) {
        const triangle = [indices[i], indices[i + 1], indices[i + 2]]
        const heights = triangle.map(index => vertices[index * 3 + 1])
        const heightCm = Math.round((Math.max(...heights) - Math.min(...heights)) * 100)
        const layer = columnLayers.get(heightCm) ?? base
        if (layer === plaster) {
            for (const index of triangle) {
                uv[index * 2] = (vertices[index * 3] + vertices[index * 3 + 2]) * 1.25
                uv[index * 2 + 1] = vertices[index * 3 + 1] * 1.25
            }
        } else if (heightCm === 169) {
            // В атласе прямо над штукатуркой запечена старая полоса. Оставляем запас для фильтрации у верхнего края.
            for (const index of triangle) {
                if (vertices[index * 3 + 1] > 1) uv[index * 2 + 1] = mesh.uv[index * 2 + 1] + 8 / 512
            }
        }
        faces.append(textures.vertices, column, triangle, layer)
    }
}

function timingBoard({vertices, indices}) {
    const corners = [...new Set(indices)].map(index => index * 3)
    const x = vertices[0]
    if (corners.length !== 4 || corners.some(i => Math.abs(vertices[i] - x) > .001)) {
        throw new Error('Проверьте плоскость табло')
    }
    const z = corners.map(i => vertices[i + 2])
    return [x, Math.min(...z), x, Math.max(...z)].map(value => Number(value.toFixed(3)))
}

function addBanner(mesh, {layer, width, rows}) {
    const {indices, uv} = mesh
    const local = new Float32Array(uv.length)
    const banner = {...mesh, uv: local}
    for (let i = 0; i < indices.length; i += 3) {
        const triangle = [indices[i], indices[i + 1], indices[i + 2]]
        const row = Math.floor(uv[2 * triangle[0] + 1] * rows)
        for (const index of triangle) {
            const u = uv[index * 2], v = uv[index * 2 + 1] * rows
            if (u < 0 || u > 1 || row < 0 || row >= rows || v < row || v > row + 1) {
                throw new Error('Проверьте границы развёртки ' + mesh.name)
            }
            local[index * 2] = u * width / bannerWidth
            local[index * 2 + 1] = v - row
        }
        faces.append(textures.vertices, banner, triangle, -(layer + row + 1))
    }
}

function encodeBanners(textureData) {
    const images = []
    for (const [name, {layer, width, rows}] of banners) {
        const source = decode(textureData.get(name))
        if (source.width !== width || source.height !== rows * bannerHeight) {
            throw new Error('Проверьте размер ' + name)
        }
        for (let row = 0; row < rows; row++) {
            const image = new PNG({width: bannerWidth, height: bannerHeight})
            for (let y = 0; y < bannerHeight; y++) {
                const start = (row * bannerHeight + y) * width * 4
                const offset = y * bannerWidth * 4
                image.data.set(source.data.subarray(start, start + width * 4), offset)
                if (width < bannerWidth) {
                    const edge = offset + width * 4
                    image.data.fill(image.data.subarray(edge - 4, edge), edge, offset + bannerWidth * 4)
                }
            }
            for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255
            images[layer + row] = image
        }
    }
    return encodeTextureArray(images, bannerWidth, bannerHeight)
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
    }
    if (!draw || name === 'PillarIDs') return
    if (material.name === 'Floor' || material.name === 'Outer98Concrete') {
        const {txDiffuse, txDetail, txNormalDetail} = material.textures
        textures.addAsphalt(mesh, {txDiffuse, txDetailR: txDetail, txDetailNM: txNormalDetail})
        return
    }
    if (material.name === 'Diffuser') {
        output.ceilingLights = ceilingLights(mesh)
        addGeometry(mesh, output.scene, 0xf7f9ff)
        return
    }
    if (material.name === 'Env7_Timing') output.timingBoard = timingBoard(mesh)
    const banner = banners.get(material.textures.txDiffuse)
    if (banner) return addBanner(mesh, banner)
    const layer = textures.register(file, mesh, false, false)
    if (material.name === 'BandDark') columnLayers.set(22, layer)
    if (material.name === 'BandGreen') columnLayers.set(53, layer)
    if (material.name === 'HallPlaster') columnLayers.set(42, layer)
    if (material.name === 'Columns') return addColumn(mesh, layer)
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
if (!grid || !output.walls.length || !output.ceilingLights || !output.timingBoard) {
    throw new Error('Проверьте состав ' + file)
}
output.ceilingLights.timingBoard = output.timingBoard
console.log('Треугольников окружения', textures.vertices.length / 18)

const points = readCenterline(read('ai/fast_lane.ai'), 'fast', 753)
const pit = readCenterline(read('ai/pit_lane.ai'), 'pit', 141)
measureCourse(points)
const left = points.flatMap(p => [p.x + p.dz * p.left, p.z - p.dx * p.left])
const right = points.flatMap(p => [p.x - p.dz * p.right, p.z + p.dx * p.right])
const result = prepareLap(output, points, transforms, grid, pit, Number(track.pitboxes), left, right)
result.course.validSurfaces = ['ROAD']
result.course.pitLane = pit.flatMap(({x, z}) => [Number(x.toFixed(3)), Number(z.toFixed(3))])
if (Math.abs(result.lap.meters - Number(track.length)) > 1) throw new Error('Проверьте длину круга')
console.log(result.lap, result.start)

// Формат v8 требует обе карты обочин даже в закрытом зале без травы и гравия.
textures.groundNames = ['BandGreen.dds', 'Foil.dds']
textures.collect(textureData)
output.banners = encodeBanners(textureData)
const files = writePackage(target, id, output, materials, result)
const report = {
    lap: result.lap, clipped: faces.clipped,
    kerbs: kerbs.measure(target, materials, result.course, files.surface.sha256)
}
writeFileSync(join(target, 'report.json'), JSON.stringify(report, null, 2))
console.table(files)
