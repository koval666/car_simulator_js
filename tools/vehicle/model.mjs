import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Box3, Matrix4, Quaternion, Vector3 } from 'three'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { bodyModelOffset, validateVehicleProfile } from '../../src/vehicle/profile.ts'
import { modelHubHeight } from '../../src/vehicle/kinematics.ts'
import { readKn5 } from '../kn5.mjs'
import { Glb, saveModels } from '../glb.mjs'
import { openData } from './data.mjs'
import { merge, optimize, removeDuplicateFaces } from './geometry.mjs'
import { createMaterials, isPaintedPanel, materialName } from './modelMaterials.mjs'
import { optimizePanel } from './panelGeometry.mjs'

const sides = ['LF', 'RF', 'LR', 'RR']
const turn = new Matrix4().makeRotationY(Math.PI)
const levels = {
    exterior: {fraction: .35, error: .00065, flags: ['LockBorder']},
    interior: {fraction: .65, error: .0003, flags: ['LockBorder']},
    distant: {fraction: .1, error: .003, flags: ['Permissive']},
    far: {fraction: .025, error: .012, flags: ['Permissive']}
}
const denseExterior = {fraction: .28, error: .0006, flags: ['Permissive', 'PreserveFolds']}
const windowTrim = new Set(['black_glass', 'solid'])

function simplification(level, material, indexCount) {
    if (['ribwindow2', 'ksGlass', 'glassF', 'int_glass', 'glass'].includes(material.name)) return
    if (level === 'exterior' && indexCount > 30000 && !material.alphaMode) return denseExterior
    const glass = material.doubleSided && material.alphaMode === 'BLEND'
    if ((level === 'distant' || level === 'far') && (glass || windowTrim.has(material.name))) {
        // При большом допуске слипаются стороны рассеивателей и смещаются кромки окон.
        return levels.exterior
    }
    return levels[level]
}

function selectMesh(mesh) {
    if (mesh.material.name === 'damage_glass') return false
    if (!mesh.enabled || !mesh.visible || !mesh.renderable || mesh.lodIn > 0) return false
    return mesh.parents.every(p => (p.enabled || p.name === 'COCKPIT_LR')
        && !p.name.startsWith('RIM_BLUR_') && p.name !== 'CINTURE_ON')
}

function groupName(mesh) {
    for (let i = mesh.parents.length - 1; i >= 0; i--) {
        const {name} = mesh.parents[i]
        if (/^(WHEEL|DISC)_[LR][FR]$/.test(name)) return name.replace('DISC_', 'WHEEL_')
        if (/^(SUSP|HUB)_[LR][FR]$/.test(name)) return name.replace('SUSP_', 'HUB_')
        if (/^(COCKPIT|STEER)_[HL]R$/.test(name)) return name
    }
    return 'BODY'
}

function wheelGeometry(meshes, profile, side) {
    const axle = side[1] === 'F' ? profile.front : profile.rear
    const tread = meshes.filter(mesh => mesh.group === 'WHEEL_' + side
        && (mesh.parents.some(p => p.name === 'TYRE_' + side) || mesh.material.name === 'TIRETHREAD'))
    if (!tread.length) throw new Error('Нет шины ' + side)

    const bounds = new Box3()
    for (const mesh of tread) bounds.union(new Box3().setFromArray(mesh.vertices))
    const center = bounds.getCenter(new Vector3())
    const wheel = tread[0].parents.find(parent => parent.name === 'WHEEL_' + side)
    if (!wheel) throw new Error('Нет оси колеса ' + side)

    // Развал и схождение задаёт ступица в игре. Поворот вокруг самой оси сохраняем.
    const axis = new Vector3().fromArray(wheel.world).normalize()
    const align = new Quaternion()
    if (Math.hypot(axis.y, axis.z) > 1e-6) align.setFromUnitVectors(axis, new Vector3(axis.x < 0 ? -1 : 1, 0, 0))
    const toWheel = new Matrix4().makeRotationFromQuaternion(align)
        .multiply(new Matrix4().makeTranslation(-center.x, -center.y, -center.z))
    const point = new Vector3()
    let radius = 0
    for (const {vertices} of tread) {
        for (let i = 0; i < vertices.length; i += 3) {
            point.fromArray(vertices, i).applyMatrix4(toWheel)
            radius = Math.max(radius, Math.hypot(point.y, point.z))
        }
    }
    const scale = axle.tire.radius / radius
    if (!(scale > .85 && scale < 1.15)) throw new Error('Неожиданный радиус ' + side + ' ' + radius)
    const local = new Matrix4().makeScale(1, scale, scale).multiply(turn).multiply(toWheel)
    const frontShare = profile.body.frontWeightShare
    const axleShare = side[1] === 'F' ? frontShare : 1 - frontShare
    const load = profile.body.mass * 9.81 * axleShare / 2
    const hubHeight = modelHubHeight(axle, load)
    const position = new Vector3(
        (side[0] === 'L' ? -1 : 1) * axle.track / 2,
        hubHeight,
        (side[1] === 'F' ? -1 : 1) * profile.body.wheelbase / 2
    )
    return {side, center, position, local}
}

function loadCar(source, profile) {
    const data = openData(join(source, 'data'))
    const file = data.ini('lods.ini').section('LOD_0').text('FILE')
    if (!/^[^/\\:]+\.kn5$/i.test(file)) throw new Error('Ожидается имя файла KN5 в LOD_0')
    const meshes = []
    const {textureData, transforms} = readKn5(readFileSync(join(source, file)), mesh => {
        if (!selectMesh(mesh)) return
        if (mesh.transform.determinant() < 0) {
            const {indices} = mesh
            for (let i = 0; i < indices.length; i += 3) {
                const b = indices[i + 1]
                indices[i + 1] = indices[i + 2]
                indices[i + 2] = b
            }
        }
        mesh.group = groupName(mesh)
        meshes.push(mesh)
    }, {details: true})
    const wheels = sides.map(side => wheelGeometry(meshes, profile, side))
    const rest = new Matrix4().makeRotationX(profile.body.pose?.pitch ?? 0)
        .setPosition(...bodyModelOffset(profile.body))
    const toBody = rest.clone().invert()
    const offset = new Vector3()
    for (const {center, position} of wheels) {
        const hub = position.clone().applyMatrix4(toBody)
        offset.y += (hub.y - center.y) / 4
        offset.z += (hub.z + center.z) / 4
    }
    const toCar = new Matrix4().makeTranslation(offset).multiply(turn)
    const graphics = data.ini('car.ini', {includeSections: ['GRAPHICS']}).section('GRAPHICS')
    const eye = new Vector3(...graphics.point('DRIVEREYES')).applyMatrix4(toCar)
    const pitch = graphics.number('ON_BOARD_PITCH_ANGLE', 0) * Math.PI / 180
    const target = new Vector3(0, Math.sin(pitch), -Math.cos(pitch)).add(eye)
    const view = {id: profile.id, revision: profile.revision, eye: eye.toArray(), target: target.toArray(), pitch}
    return {meshes, wheels, toCar, rest, transforms, view, textures: textureData, carId: basename(source)}
}

function prepareGroups(glb, car, level) {
    const {transforms, toCar, wheels, meshes, rest} = car
    const groups = new Map()
    const interior = level === 'interior'
    const far = level === 'far'
    const detail = interior ? 'HR' : 'LR'
    const source = !interior && meshes.some(m => m.group === 'STEER_LR') ? 'LR' : 'HR'
    function group(name, sourceName, parent, matrix, local) {
        const translation = new Vector3().setFromMatrixPosition(matrix).toArray()
        const rotation = new Quaternion().setFromRotationMatrix(matrix).normalize().toArray()
        const node = far ? body : glb.addNode(name, parent, {translation, rotation})
        if (far) {
            local = matrix.clone().multiply(local)
            if (!/^(WHEEL|HUB)_/.test(name)) local.premultiply(rest)
        }
        groups.set(sourceName, {node, local})
        return node
    }

    const identity = new Matrix4()
    const body = far ? glb.addNode('BODY') : undefined
    const cabin = group('COCKPIT_' + detail, 'COCKPIT_' + source, undefined, identity, toCar)
    const steer = transforms.filter(t => t.name === 'STEER_' + source)
    if (steer.length !== 1) throw new Error('Нужен один узел STEER_' + source)
    const world = toCar.clone().multiply(new Matrix4().fromArray(steer[0].world)).multiply(turn)
    const pivot = new Matrix4().extractRotation(world).copyPosition(world)
    group('STEER_' + detail, 'STEER_' + source, cabin, pivot, pivot.clone().invert().multiply(toCar))

    if (!interior) {
        group('BODY', 'BODY', undefined, identity, toCar)
        for (const {side, local, position} of wheels) {
            const hubPosition = new Matrix4().makeTranslation(position)
            const hub = group('HUB_' + side, 'HUB_' + side, undefined, hubPosition, local)
            group('WHEEL_' + side, 'WHEEL_' + side, hub, far ? hubPosition : identity, local)
        }
    }
    return groups
}

function panelMaterials(meshes, additional) {
    const names = new Set()
    const missing = new Set(additional)
    for (const mesh of meshes) {
        if (mesh.group !== 'BODY') continue
        const name = materialName(mesh.material, mesh.name)
        if (missing.has(name) || isPaintedPanel(mesh.material, mesh.name)) names.add(name)
        missing.delete(name)
    }
    if (missing.size) throw new Error('Не найдены материалы кузова: ' + [...missing].join(', '))
    if (!names.size) console.warn('Панели не распознаны. Проверьте материалы BODY и параметр --panel-material.')
    return names
}

function exportLevel(car, skin, level, exterior) {
    const glb = new Glb()
    const groups = prepareGroups(glb, car, level)
    const interior = level === 'interior'
    const convert = exterior ? undefined : createMaterials({
        textures: car.textures, skin, addTexture: glb.addTexture.bind(glb), interior, carId: car.carId
    })
    const materials = new Map()
    const batches = new Map()
    for (const mesh of car.meshes) {
        const group = groups.get(mesh.group)
        if (!group) continue
        const name = materialName(mesh.material, mesh.name)
        if (!materials.has(name)) {
            const material = exterior ? exterior.get(name)?.material : convert(mesh.material, mesh.name)
            if (!material || material.name !== name) throw new Error('Проверьте материал ' + name)
            const index = glb.materials.push(exterior ? {name} : material) - 1
            materials.set(name, {material, index})
        }
        const {material, index} = materials.get(name)
        const {node, local} = group
        const key = material.alphaMode === 'BLEND' ? mesh : node.name + '/' + index
        if (!batches.has(key)) batches.set(key, {node, index, material, parts: []})
        batches.get(key).parts.push({mesh, local})
    }

    let triangles = 0
    let calls = 0
    for (const {node, index, material, parts} of batches.values()) {
        const merged = merge(parts, material.normalTexture)
        merged.indices = removeDuplicateFaces(merged)
        if (!merged.indices.length) continue
        const panel = parts[0].mesh.group === 'BODY' && car.panels.has(material.name)
        const geometry = panel
            ? exportPanel(merged, level, material.name)
            : optimize(merged, simplification(level, material, merged.indices.length))
        glb.addMesh(node, index, geometry)
        triangles += geometry.indices.length / 3
        calls++
    }
    for (const {node} of groups.values()) {
        if (!node.children?.length) throw new Error('Пустой узел ' + node.name)
    }
    const data = glb.serialize()
    console.log(level, {bytes: data.length, triangles, calls, materials: materials.size})
    return {name: level + '.glb', data, materials}
}

function exportPanel(merged, level, name) {
    const {geometry, attempts} = optimizePanel(merged, level)
    console.log(level, name, JSON.stringify(attempts))
    return geometry
}

const {positionals, values} = parseArgs({
    options: {skin: {type: 'string'}, 'panel-material': {type: 'string', multiple: true}},
    allowPositionals: true
})
if (positionals.length !== 3) {
    throw new Error('node tools/vehicle/model.mjs <car-directory> <profile.json> <output-directory> [--skin name] [--panel-material name]')
}
const [source, profilePath, target] = positionals.map(path => resolve(path))
if (values.skin && /[/\\:]|^\.{1,2}$/.test(values.skin)) throw new Error('Ожидается название ливреи')
const skin = values.skin ? join(source, 'skins', values.skin) : undefined
if (skin && !existsSync(skin)) throw new Error('Нет ливреи ' + skin)
const profile = JSON.parse(readFileSync(profilePath, 'utf8'))
validateVehicleProfile(profile)
await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])
const car = loadCar(source, profile)
car.panels = panelMaterials(car.meshes, values['panel-material'])
const exterior = exportLevel(car, skin, 'exterior')
saveModels(target, [
    exterior, exportLevel(car, skin, 'interior'),
    exportLevel(car, skin, 'distant', exterior.materials),
    exportLevel(car, skin, 'far', exterior.materials),
    {name: 'view.json', data: JSON.stringify(car.view, null, 2) + '\n'}
])
