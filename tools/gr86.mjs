import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Box3, Matrix3, Matrix4, Quaternion, Vector3 } from 'three'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import { readKn5 } from './kn5.mjs'
import { Glb } from './glb.mjs'
import { createMaterials, materialName, tachometerMaterial } from './gr86-materials.mjs'

const source = resolve('references/tbb_toyota_gr86_premium')
const skin = resolve(source, 'skins/Neptune 2.0')
const target = resolve('public/cars/gr86')
const sides = ['LF', 'RF', 'LR', 'RR']
const turn = new Matrix4().makeRotationY(Math.PI)
const toCar = new Matrix4().makeTranslation(0, -.012, .0129).multiply(turn)
const hidden = new Set(['int_windshield', 'int_dash_lights'])

function readRpmThresholds() {
    const ini = readFileSync(resolve(source, 'extension/digital.ini'), 'utf8')
    const thresholds = new Map()
    for (const block of ini.split(/^\[EMISSIVE_\.\.\.\]/m)) {
        if (!/^BIND_TO\s*=\s*RPM\s*$/m.test(block)) continue
        const name = block.match(/^NAME\s*=\s*(\S+)/m)?.[1]
        const rpm = Number(block.match(/^INPUT_THRESHOLD\s*=\s*(\d+)\s*$/m)?.[1])
        if (!name || !(rpm > 0) || thresholds.has(name)) {
            throw new Error('Неверные пороги тахометра GR86')
        }
        thresholds.set(name, rpm)
    }
    if (thresholds.size !== 54) throw new Error('Неполная шкала оборотов GR86')
    return thresholds
}

function readCar() {
    const data = readFileSync(resolve(source, 'toyota_gr86_premium.kn5'))
    const meshes = new Array()
    const thresholds = readRpmThresholds()
    const skipped = new Map()
    function select(mesh) {
        const enabled = mesh.enabled && mesh.parents.every(p => p.enabled || p.name === 'COCKPIT_LR')
        const material = mesh.material.name
        const included = material === tachometerMaterial
            ? thresholds.has(mesh.name) && groupName(mesh) === 'COCKPIT_HR'
            : !hidden.has(material)
        if (enabled && mesh.visible && mesh.renderable && included) meshes.push(mesh)
        else skipped.set(material, (skipped.get(material) ?? 0) + 1)
    }

    const {textureData, transforms} = readKn5(data, select, {details: true})
    console.log('Пропущено сеток по материалу', Object.fromEntries(skipped))
    const paint = meshes.find(m => m.material.name === 'ext_body')
    if (!paint) throw new Error('В модели отсутствует кузов GR86')

    const size = new Box3().setFromArray(paint.vertices).getSize(new Vector3())
    if (!(Math.abs(size.x - 1.775) < .01 && Math.abs(size.z - 4.265) < .01)) {
        throw new Error('Неожиданные габариты GR86')
    }
    console.log('Размеры окрашенных панелей, м', size.toArray().map(x => x.toFixed(4)))
    return {meshes, textures: textureData, transforms, thresholds}
}

function createGroups(glb, transforms, detail) {
    function world(name) {
        const found = transforms.filter(t => t.name === name)
        if (found.length !== 1) throw new Error(`Не найден единственный узел ${name}`)
        return new Matrix4().fromArray(found[0].world)
    }

    const groups = new Map()
    function group(name, parent, matrix, fromWorld) {
        const translation = new Vector3().setFromMatrixPosition(matrix).toArray()
        const rotation = new Quaternion().setFromRotationMatrix(matrix).normalize().toArray()
        const node = glb.addNode(name, parent, {translation, rotation})
        groups.set(name, {node, fromWorld, batches: new Map()})
        return node
    }

    const identity = new Matrix4()
    const cabin = group(`COCKPIT_${detail}`, undefined, identity, toCar)
    const steerName = `STEER_${detail}`
    const steer = toCar.clone().multiply(world(steerName)).multiply(turn)
    const pivot = new Matrix4().extractRotation(steer).copyPosition(steer)
    group(steerName, cabin, pivot, pivot.clone().invert().multiply(toCar))

    if (detail === 'LR') {
        group('BODY', undefined, identity, toCar)
        for (const side of sides) {
            const center = world(`WHEEL_${side}`)
            const local = turn.clone().multiply(center.clone().invert())
            const position = new Matrix4().copyPosition(toCar.clone().multiply(center))
            const hub = group(`HUB_${side}`, undefined, position, local)
            group(`WHEEL_${side}`, hub, identity, local)
        }
    }
    return groups
}

function groupName(mesh) {
    for (const {name} of mesh.parents) {
        if (/^SUSP_/.test(name)) return name.replace('SUSP_', 'HUB_')
        if (/^DISC_/.test(name)) return name.replace('DISC_', 'WHEEL_')
        if (/^WHEEL_/.test(name)) return name
        if (/^COCKPIT_/.test(name)) return mesh.parents.find(p => p.name.startsWith('STEER_'))?.name ?? name
    }
    return 'BODY'
}

function tireTransform(mesh, fromWorld) {
    const point = new Vector3()
    let radius = 0
    for (let i = 0; i < mesh.vertices.length; i += 3) {
        point.fromArray(mesh.vertices, i).applyMatrix4(fromWorld)
        radius = Math.max(radius, Math.hypot(point.y, point.z))
    }
    if (Math.abs(radius - .3126) > .001) throw new Error(`Неожиданный радиус шины ${radius}`)
    const scale = .3146 / radius
    return new Matrix4().makeScale(1, scale, scale).multiply(fromWorld)
}

function tangentSigns(indices, uv) {
    const signs = new Int8Array(uv.length / 2)
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 2
        const b = indices[i + 1] * 2
        const c = indices[i + 2] * 2
        const determinant = (uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1])
            - (uv[c] - uv[a]) * (uv[b + 1] - uv[a + 1])
        if (determinant) signs[a / 2] = signs[b / 2] = signs[c / 2] = Math.sign(determinant)
    }
    return signs
}

function merge(meshes, fromWorld, normalMap, scaleTires = false) {
    const count = meshes.reduce((sum, m) => sum + m.vertices.length / 3, 0)
    const positions = new Float32Array(count * 3)
    const normals = new Float32Array(count * 4)
    const tangents = normalMap && new Float32Array(count * 4)
    const uv = new Float32Array(count * 2)
    const indices = new Uint32Array(meshes.reduce((sum, m) => sum + m.indices.length, 0))
    const v = new Vector3()
    const n = new Vector3()
    let start = 0
    let index = 0
    for (const mesh of meshes) {
        const local = scaleTires && mesh.material.name === 'ext_tyre' ? tireTransform(mesh, fromWorld) : fromWorld
        const basis = local.clone().multiply(mesh.transform)
        const normalMatrix = new Matrix3().getNormalMatrix(basis)
        const signs = tangents && tangentSigns(mesh.indices, mesh.uv)
        for (let i = 0; i < mesh.vertices.length; i += 3) {
            const j = start + i / 3
            v.fromArray(mesh.vertices, i).applyMatrix4(local).toArray(positions, j * 3)
            n.fromArray(mesh.normals, i).applyNormalMatrix(normalMatrix).toArray(normals, j * 4)
            if (tangents) {
                v.fromArray(mesh.tangents, i).transformDirection(basis)
                v.addScaledVector(n, -v.dot(n)).normalize().toArray(tangents, j * 4)
                tangents[j * 4 + 3] = signs[i / 3] || 1
            }
        }
        uv.set(mesh.uv, start * 2)
        for (const i of mesh.indices) indices[index++] = start + i
        start += mesh.vertices.length / 3
    }
    for (const array of [positions, normals, tangents, uv]) {
        if (array && !array.every(Number.isFinite)) throw new Error('Нечисловые данные геометрии')
    }
    return {positions, normals, tangents, uv, indices}
}

function optimize(geometry, interior) {
    const {positions, normals, tangents, uv} = geometry
    let {indices} = geometry
    if (interior && indices.length > 12000) {
        const target = Math.floor(indices.length * .25 / 3) * 3
        const [simplified] = MeshoptSimplifier.simplifyWithAttributes(
            indices, positions, 3, normals, 4, [.002, .002, .002, 0], null,
            target, .001, ['ErrorAbsolute', 'LockBorder']
        )
        indices = simplified
    }
    const [remap, count] = MeshoptEncoder.reorderMesh(indices, true, true)
    if (!count || indices.some(i => i >= count)) throw new Error('Неверные индексы после оптимизации')

    function compact(array, width, precision = 0) {
        const result = new Float32Array(count * width)
        for (let i = 0; i < remap.length; i++) {
            if (remap[i] >= count) continue
            for (let k = 0; k < width; k++) {
                const value = array[i * width + k]
                result[remap[i] * width + k] = precision ? Math.round(value * precision) / precision : value
            }
        }
        return result
    }
    return {
        positions: compact(positions, 3, 65536),
        normals: compact(normals, 4),
        tangents: tangents && compact(tangents, 4),
        uv: compact(uv, 2, 65536),
        indices: count <= 65535 ? new Uint16Array(indices) : indices,
    }
}

function exportTachometer(glb, group, index, parts, thresholds) {
    if (new Set(parts.map(part => part.name)).size !== thresholds.size || parts.length !== thresholds.size) {
        throw new Error('Неполный комплект сегментов тахометра GR86')
    }

    parts.sort((a, b) => thresholds.get(a.name) - thresholds.get(b.name))
    const rpmSteps = new Array()
    let count = 0
    for (const part of parts) {
        const rpm = thresholds.get(part.name)
        count += part.indices.length
        const previous = rpmSteps.at(-1)
        if (previous?.rpm === rpm) previous.count = count
        else rpmSteps.push({rpm, count})
    }

    // Перестановка треугольников оптимизатором нарушила бы порядок включения сегментов.
    const geometry = merge(parts, group.fromWorld, false)
    glb.addMesh(group.node, index, geometry, 'TACHOMETER', {rpmSteps})
    return count / 3
}

function exportModel({meshes, textures, transforms, thresholds}, interior) {
    const glb = new Glb()
    const groups = createGroups(glb, transforms, interior ? 'HR' : 'LR')
    const convertMaterial = createMaterials({textures, skin, addTexture: glb.addTexture.bind(glb), interior})
    const materials = new Map()
    for (const mesh of meshes) {
        const group = groups.get(groupName(mesh))
        if (!group) continue
        const name = materialName(mesh.material, mesh.name)
        if (!materials.has(name)) {
            const material = convertMaterial(mesh.material, mesh.name)
            materials.set(name, glb.materials.push(material) - 1)
        }
        const index = materials.get(name)
        const key = glb.materials[index].alphaMode === 'BLEND' ? mesh : index
        if (!group.batches.has(key)) group.batches.set(key, {index, parts: []})
        group.batches.get(key).parts.push(mesh)
    }

    if (interior && !materials.has(tachometerMaterial)) throw new Error('Отсутствует тахометр GR86')
    let triangles = 0
    let calls = 0
    for (const [name, group] of groups) {
        if (!group.batches.size) throw new Error(`Пустой узел ${name}`)
        if (name.startsWith('WHEEL_') && !['disk', 'ext_tyre', 'ext_rim_black'].every(
            part => group.batches.has(materials.get(part))
        )) throw new Error(`Неполное колесо ${name}`)
        if (name.startsWith('HUB_') && !group.batches.has(materials.get('caliper'))) {
            throw new Error(`Нет суппорта ${name}`)
        }
        for (const {index, parts} of group.batches.values()) {
            if (index === materials.get(tachometerMaterial)) {
                triangles += exportTachometer(glb, group, index, parts, thresholds)
            } else {
                const merged = merge(parts, group.fromWorld, glb.materials[index].normalTexture, true)
                const geometry = optimize(merged, interior)
                glb.addMesh(group.node, index, geometry)
                triangles += geometry.indices.length / 3
            }
            calls++
        }
    }
    if (!interior && !materials.has('brake_lights')) throw new Error('Отсутствует материал стоп-сигналов')
    const data = glb.serialize()
    if (data.length > 50 * 1024 * 1024) throw new Error('Превышен лимит размера GLB')
    const name = interior ? 'interior.glb' : 'exterior.glb'
    console.log(name, {bytes: data.length, triangles, calls, materials: materials.size})
    return {path: resolve(target, name), data, materials: glb.materials}
}

function distantBatches(meshes) {
    const batches = new Map()
    function add(mesh, name = materialName(mesh.material, mesh.name)) {
        if (!batches.has(name)) batches.set(name, [])
        batches.get(name).push(mesh)
    }

    const original = new Set(['ext_glass_windows', 'ext_headlight_detail', 'ext_tail_glass_detail', 'ext_plate'])
    for (const mesh of meshes) {
        if (original.has(mesh.material.name)) add(mesh)
    }

    function readLod(level, select) {
        const data = readFileSync(resolve(source, `toyota_gr86_premium_lod_${level}.kn5`))
        readKn5(data, mesh => {
            if (mesh.active && mesh.visible && mesh.renderable) select(mesh, mesh.material.name)
        }, {details: true})
    }

    const exterior = new Set([
        'black', 'mirror', 'ext_metal', 'ext_smooth_plastic', 'ext_plastic_gloss',
        'ext_radiator', 'ext_gr_badge', 'ext_wiper_detail', 'ext_glass', 'ext_reverse_glass',
        'ext_headlight_glass', 'ext_headlight_detail3', 'ext_headlight_detail_white',
        'ext_tail_light_detail_middle', 'EXT_REFLECTOR_orange', 'EXT_REFLECTOR_red',
        'ext_rim_black', 'ext_rim_chrome', 'disk',
    ])
    readLod('b', (mesh, name) => {
        if (exterior.has(name) && groupName(mesh) !== 'STEER_LR') add(mesh)
        if (name === 'ext_rim_toyota_logo') add(mesh, 'mirror')
        if (name === 'caliper') add(mesh, 'ext_metal')
    })

    const cabin = new Set(['int_cushion', 'int_plastic_rough', 'int_leather_dash', 'int_smooth_plastic', 'int_carpet'])
    readLod('c', (mesh, name) => {
        if (name === 'ext_body' || name === 'ext_tyre' || name === 'ext_chrome') add(mesh)
        if (cabin.has(name)) add(mesh, 'int_plastic_rough')
    })
    return batches
}

function exportDistant(meshes, exteriorMaterials) {
    const glb = new Glb()
    const body = glb.addNode('BODY')
    const batches = distantBatches(meshes)
    let triangles = 0
    for (const [name, parts] of batches) {
        const material = exteriorMaterials.find(m => m.name === name)
        if (!material) throw new Error(`В основной модели GR86 нет материала ${name}`)
        const index = glb.materials.push({name}) - 1
        const geometry = optimize(merge(parts, toCar, material.normalTexture), false)
        glb.addMesh(body, index, geometry)
        triangles += geometry.indices.length / 3
    }
    for (const name of ['ext_body', 'ext_glass_windows', 'ext_tyre', 'ext_rim_black', 'ext_plate', 'brake_lights']) {
        if (!batches.has(name)) throw new Error(`В дальней модели GR86 нет материала ${name}`)
    }
    const data = glb.serialize()
    console.log('distant.glb', {bytes: data.length, triangles, calls: batches.size})
    return {path: resolve(target, 'distant.glb'), data}
}

function save(models) {
    mkdirSync(target, {recursive: true})
    const staging = mkdtempSync(resolve(target, '.export-'))
    const files = models.map(({path, data}, i) => ({path, data, temp: resolve(staging, String(i))}))
    const replaced = new Map()
    try {
        for (const {temp, data} of files) writeFileSync(temp, data)
        for (const {temp, path} of files) {
            const previous = existsSync(path) ? readFileSync(path) : null
            renameSync(temp, path)
            replaced.set(path, previous)
        }
    } catch (error) {
        for (const [path, previous] of replaced) {
            if (previous) writeFileSync(path, previous)
            else unlinkSync(path)
        }
        throw error
    } finally {
        for (const {temp} of files) {
            if (existsSync(temp)) unlinkSync(temp)
        }
        rmdirSync(staging)
    }
}

await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready])
const car = readCar()
const exterior = exportModel(car, false)
const distant = exportDistant(car.meshes, exterior.materials)
save(process.argv.includes('--distant') ? [distant] : [exterior, exportModel(car, true), distant])
