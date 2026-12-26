import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { readKn5 } from './kn5.mjs'
import { heightSampler, prepareLap } from './lap.mjs'
import { sections, writePackage } from './trackPackage.mjs'
import { TrackTextures } from './trackTextures.mjs'
import { SceneryFaces } from './sceneryFaces.mjs'
import { KerbReport } from './kerbReport.mjs'

export async function convertSmp(profile, slug) {
    const kerbs = new KerbReport()
    const {root, id, variant, expected, title, grip, direction, meters, skip, masks, transparent,
        asphaltName, grassNames, sandName, adjustMap, simplify, winter} = profile
    const layout = 'layout_' + variant
    const target = join('public/tracks', slug)
    const read = path => readFileSync(join(root, path))
    const models = sections(read, 'models_' + layout + '.ini')
    if (models.map(m => m.FILE).join() !== expected) {
        throw new Error('Проверьте набор моделей для ' + slug)
    }
    const surfaces = sections(read, layout + '/data/surfaces.ini')
    if (profile.closedRoads?.size) {
        surfaces.push({...surfaces.find(s => s.KEY === 'ROAD'), KEY: 'CLOSED', IS_VALID_TRACK: '0'})
    }
    const materials = surfaces.map(({KEY, FRICTION}) => ({
        key: KEY === 'SAND' ? 'GRAVEL' : KEY === 'PITLANE' ? 'PITS' : KEY,
        friction: grip ? grip[KEY] : Number(FRICTION)
    }))
    const validSurfaces = surfaces.filter(s => s.IS_VALID_TRACK === '1' && !['PITS', 'PITLANE'].includes(s.KEY)).map(s => s.KEY)
    if (validSurfaces.join() !== 'ROAD' || materials.some(m => !m.key || !(m.friction > 0))) {
        throw new Error('Проверьте поверхности для ' + slug)
    }

    function trajectory(lane) {
        const path = layout + '/ai/' + lane + '_lane'
        const data = read(path + '.ai')
        if (profile.readLine) return profile.readLine(data, lane)
        const payload = inflateSync(read(path + '_payloads.bin'))
        const count = data.readUInt32LE(4)
        const extra = 20 + count * 20
        if (data.readUInt32LE() !== 7 || count < 3 || payload.length !== 4 + count * 84 ||
            payload.readUInt32LE() !== count || data.readUInt32LE(extra - 4) !== count) {
            throw new Error('Проверьте формат ' + path)
        }
        const points = Array.from({length: count}, (_, i) => {
            const field = index => payload.readFloatLE(4 + i * 84 + index * 4)
            const x = data.readFloatLE(16 + i * 20), z = data.readFloatLE(24 + i * 20)
            const dx = field(9), dz = field(11), length = Math.hypot(dx, dz)
            const left = field(2), right = field(3)
            if (lane === 'fast' && (left !== data.readFloatLE(extra + 72 * i + 20) ||
                right !== data.readFloatLE(extra + 72 * i + 24))) throw new Error('Ширины AI расходятся у ' + i)
            if (!(length > .98 && length < 1.01 && Number.isFinite(x + z))) {
                throw new Error('Неверное сечение ' + path + ' ' + i)
            }
            return {x, z, dx: dx / length, dz: dz / length, left, right}
        })
        if (lane === 'fast') {
            profile.limitBranches?.(points)
            if (points.some(({left, right}) => !(left > 0 && right > 0 && left + right < 40))) {
                throw new Error('Неверная ширина ' + path)
            }
        }
        return points
    }

    function collect(mesh, file, output) {
        if (!mesh.active) return
        const {vertices, material, name} = mesh
        let {indices} = mesh
        const sourceKey = name.match(/^\d+([A-Z]+)/)?.[1]
        const key = profile.closedRoads?.has(name) ? 'CLOSED' : profile.surfaceKeys?.[sourceKey] ?? sourceKey
        const index = surfaces.findIndex(s => s.KEY === key)
        if (key && key !== 'WALL' && index < 0) throw new Error('Неизвестная поверхность ' + name)
        const draw = mesh.visible && mesh.renderable && !mesh.lodIn && !skip.has(material.name)
        const asphalt = draw && (material.name === asphaltName || profile.extraAsphalt?.includes(material.name))
        const snow = winter && ['grass', 'Background', 'snow', 'sand'].includes(material.name)
        const color = snow ? 0xd8e2ec : grassNames.includes(material.name) ? 0x81954d : material.name === sandName ? 0xb8a381 : undefined
        if (asphalt && winter) {
            const {txDiffuse, txDetail, txNormalDetail} = material.textures
            output.textures.addAsphalt(mesh, {txDiffuse, txDetailR: txDetail, txDetailNM: txNormalDetail})
        } else if (asphalt) output.textures.addAsphalt(mesh)
        if (material.name === grassNames[0]) {
            output.textures.groundNames[0] = material.textures.txDetailG
            if (!sandName) output.textures.groundNames[1] = material.textures.txDetailR
        }
        if (material.name === sandName) output.textures.groundNames[1] = material.textures.txDetail
        const foliage = material.shader === 'ksTree' || material.name === 'treeline'
        const blended = transparent.has(material.name)
        const marking = masks.has(material.name)
        const mapped = draw && !asphalt && color === undefined
        const masked = foliage || blended || marking || material.alphaTest || material.shader.startsWith('ksPerPixelAT')
        const layer = mapped ? output.textures.register(file, mesh, foliage, masked) : undefined
        if (!draw && !key) return
        kerbs.collect(file, mesh, key, draw, output.surface.length)
        const decor = !key && mapped && !foliage && !marking && !blended
        if (decor) profile.adjustDecor?.(mesh)
        if (decor && profile.selectFaces) indices = profile.selectFaces(mesh)
        if (decor && indices.length > 900 && !profile.preserveUV?.has(material.name)) {
            const error = profile.materialErrors?.[material.name] ?? profile.maxError ?? .035
            const target = Math.floor(indices.length * simplify / 3) * 3
            const [simplified] = MeshoptSimplifier.simplifyWithAttributes(new Uint32Array(indices),
                new Float32Array(vertices), 3, mesh.uv, 2, [.02, .02], null, target, error,
                ['ErrorAbsolute', 'Permissive'])
            indices = simplified
        }
        for (let i = 0; i < indices.length; i += 3) {
            const face = [indices[i], indices[i + 1], indices[i + 2]]
            if (key || color !== undefined) {
                const values = []
                for (const v of face) values.push(vertices[3 * v], vertices[3 * v + 1], vertices[3 * v + 2])
                const wall = key === 'WALL' ? values : profile.wallFace?.(name, i, values)
                if (wall) output.walls.push(...wall)
                else if (key) {
                    if (name === profile.seamMesh) profile.alignSeam(values)
                    output.surface.push(...values, index)
                }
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
            const limit = sign < 0 ? point.left : point.right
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
    const pit = trajectory('pit')
    const output = {surface: [], walls: [], scene: [], blended: [], textures: new TrackTextures({asphaltLimit: 2048, adjustMap}), faces: new SceneryFaces()}
    const transforms = []
    // В пакете v8 все текстуры после foliageStart считаются листвой.
    const trees = models.find(m => profile.trees ? m.FILE === profile.trees : ['1.kn5', '1_w.kn5'].includes(m.FILE))
    if (!trees) throw new Error('Нет модели деревьев для ' + slug)
    const ordered = models.filter(m => m !== trees).concat(trees)
    for (const {FILE, POSITION, ROTATION} of ordered) {
        if (POSITION !== '0,0,0' || ROTATION !== '0,0,0') throw new Error('Ненулевая поза ' + FILE)
        console.log(FILE)
        const info = readKn5(read(FILE), mesh => collect(mesh, FILE, output), {details: true})
        transforms.push(...info.transforms)
        output.textures.collect(info.textureData)
    }
    const grid = start(transforms, 'AC_START_0', points)
    start(transforms, 'AC_PIT_0', pit)
    profile.prepareSections?.(points, output.walls)
    profile.sealRoad?.(output.surface, materials)
    measureLimits(points, output.surface)
    profile.smoothSections?.(points)
    console.log('Треугольников окружения', (output.textures.vertices.length + output.blended.length) / 18)
    const left = points.flatMap(p => [p.x + p.dz * p.left, p.z - p.dx * p.left])
    const right = points.flatMap(p => [p.x - p.dz * p.right, p.z + p.dx * p.right])
    const result = prepareLap(output, points, transforms, grid, pit, Number(track.pitboxes), left, right)
    result.course.validSurfaces = validSurfaces
    console.log(result.lap, result.start)
    if (!(Math.abs(result.lap.meters - meters) < 10 && track.run === direction && output.walls.length)) {
        throw new Error('Проверьте длину, направление и ограждения')
    }
    const catalog = JSON.parse(readFileSync('src/world/tracks/tracks.json', 'utf8'))
    const entry = catalog.find(t => t.id === id)?.configurations.find(c => c.slug === slug)
    if (!entry || entry.name !== title || entry.length !== (profile.catalogLength ?? meters)) throw new Error('Проверьте каталог для ' + slug)
    const files = writePackage(target, entry.id, output, materials, result)
    const report = {lap: result.lap, clipped: output.faces.clipped, kerbs: kerbs.measure(target, materials, result.course, files.surface.sha256)}
    writeFileSync(join(target, 'report.json'), JSON.stringify(report, null, 2))
    console.table(files)
}
