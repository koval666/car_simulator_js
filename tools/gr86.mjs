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
const positionPrecision = 65536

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

function tireTransform(mesh, fromWorld, tolerance) {
    const point = new Vector3()
    let radius = 0
    for (let i = 0; i < mesh.vertices.length; i += 3) {
        point.fromArray(mesh.vertices, i).applyMatrix4(fromWorld)
        radius = Math.max(radius, Math.hypot(point.y, point.z))
    }
    if (Math.abs(radius - .3126) > tolerance) throw new Error(`Неожиданный радиус шины ${radius}`)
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

function merge(meshes, fromWorld, normalMap, tireTolerance = 0) {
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
        const local = tireTolerance && mesh.material.name === 'ext_tyre'
            ? tireTransform(mesh, fromWorld, tireTolerance)
            : fromWorld
        const basis = local.clone().multiply(mesh.transform)
        const normalMatrix = new Matrix3().getNormalMatrix(basis)
        const signs = tangents && tangentSigns(mesh.indices, mesh.uv)
        for (let i = 0; i < mesh.vertices.length; i += 3) {
            const j = start + i / 3
            v.fromArray(mesh.vertices, i).applyMatrix4(local).toArray(positions, j * 3)
            n.fromArray(mesh.normals, i).applyNormalMatrix(normalMatrix).toArray(normals, j * 4)
            if (tangents) {
                v.fromArray(mesh.tangents, i).transformDirection(basis)
                v.addScaledVector(n, -v.dot(n))
                if (!(v.lengthSq() > 1e-12)) {
                    // В упрощённых KN5 на вырожденных UV встречаются касательные с NaN.
                    if (Math.abs(n.x) < .9) v.set(1, 0, 0)
                    else v.set(0, 1, 0)
                    v.cross(n)
                }
                v.normalize().toArray(tangents, j * 4)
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
        positions: compact(positions, 3, positionPrecision),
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
                const merged = merge(parts, group.fromWorld, glb.materials[index].normalTexture, .001)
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

function readLod(level, select) {
    const data = readFileSync(resolve(source, `toyota_gr86_premium_lod_${level}.kn5`))
    return readKn5(data, mesh => {
        const name = mesh.material.name
        if (mesh.active && mesh.visible && mesh.renderable && !hidden.has(name) && name !== tachometerMaterial) {
            select(mesh, name)
        }
    }, {details: true})
}

function partitionMesh(mesh, classify) {
    const partitions = new Map()
    const {indices, vertices} = mesh
    for (let i = 0; i < indices.length; i += 3) {
        const triangle = indices.subarray(i, i + 3)
        const names = Array.from(triangle, j => classify(vertices[j * 3], vertices[j * 3 + 2]))
        const name = names[0]
        if (!names.every(n => n === name)) throw new Error(`Нельзя разделить сетку ${mesh.name}`)
        if (!partitions.has(name)) partitions.set(name, [])
        partitions.get(name).push(...triangle)
    }

    for (const [name, part] of partitions) partitions.set(name, {...mesh, indices: part})
    return partitions
}

function selectDistantMeshes(meshes, exteriorMaterials, add) {
    const original = new Set(['ext_glass_windows', 'ext_headlight_detail', 'ext_tail_glass_detail', 'ext_plate'])
    const trim = new Set(['int_smooth_plastic', 'int_screen', 'black', 'int_belts', 'int_speakers'])
    for (const mesh of meshes) {
        if (original.has(mesh.material.name)) add(mesh)
        const parent = groupName(mesh)
        if (parent !== 'COCKPIT_LR' && parent !== 'STEER_LR') continue
        const name = mesh.material.name
        const material = exteriorMaterials.find(m => m.name === name)
        if (material.alphaMode && material.alphaMode !== 'OPAQUE') continue
        if (parent === 'STEER_LR' || trim.has(name)) add(mesh, parent, 'int_smooth_plastic')
        else if (name === 'mirror' || name === 'int_metal') add(mesh, parent, 'int_metal')
        else add(mesh, parent, 'int_plastic_rough')
    }

    const exterior = new Set([
        'black', 'mirror', 'ext_metal', 'ext_smooth_plastic', 'ext_plastic_gloss',
        'ext_radiator', 'ext_gr_badge', 'ext_wiper_detail', 'ext_glass', 'ext_reverse_glass',
        'ext_headlight_glass', 'ext_headlight_detail3', 'ext_headlight_detail_white',
        'ext_tail_light_detail_middle', 'EXT_REFLECTOR_orange', 'EXT_REFLECTOR_red',
        'ext_rim_black', 'ext_rim_chrome', 'ext_rim_toyota_logo', 'ext_rim_small_badge',
    ])
    readLod('b', (mesh, name) => {
        if (name === 'ext_glass') {
            // После упрощения боковые стёкла отражателей местами проваливаются под оранжевую вставку.
            const v = mesh.vertices
            for (let i = 0; i < v.length; i += 3) {
                if (Math.abs(v[i]) > .8 && v[i + 2] > 1.54 && v[i + 2] < 1.72 && v[i + 1] < .55) {
                    v[i] += Math.sign(v[i]) * .001
                }
            }
        }
        if (exterior.has(name) && groupName(mesh) !== 'STEER_LR') add(mesh)
        if (name !== 'disk' && name !== 'caliper') return

        // В LOD B тормоза всех колёс объединены в две неподвижные сетки кузова.
        const parts = partitionMesh(mesh, (x, z) => (x > 0 ? 'L' : 'R') + (z > 0 ? 'F' : 'R'))
        const parent = name === 'disk' ? 'WHEEL' : 'HUB'
        for (const [side, part] of parts) add(part, `${parent}_${side}`)
    })

    readLod('c', (mesh, name) => {
        if (name === 'ext_body' || name === 'ext_tyre' || name === 'ext_chrome') add(mesh)
    })
}

function createDiffuserBacking(body) {
    // В LOD D между бампером и диффузором отсутствует полоса пластика.
    const edges = new Map()
    const key = point => point.toArray().map(v => Math.round(v * positionPrecision)).join(',')
    const onBumper = p => p.z < -2 && p.y > .3 && p.y < .5
    for (let i = 0; i < body.indices.length; i += 3) {
        const triangle = Array.from(body.indices.subarray(i, i + 3), j => new Vector3().fromArray(body.vertices, j * 3))
        for (let k = 0; k < 3; k++) {
            const a = triangle[k]
            const b = triangle[(k + 1) % 3]
            if (!onBumper(a) || !onBumper(b)) continue
            const start = key(a)
            const end = key(b)
            if (!edges.delete(`${end}:${start}`)) edges.set(`${start}:${end}`, [a, b])
        }
    }
    if (edges.size !== 8) throw new Error('Изменился нижний край бампера GR86 LOD D')

    const vertices = []
    const normals = []
    const indices = []
    const inset = p => new Vector3(p.x, .24, p.z + .1)
    for (const [a, b] of edges.values()) {
        const offset = vertices.length / 3
        const normal = a.clone().sub(b).cross(inset(b).sub(b)).normalize()
        for (const point of [b, a, inset(b), inset(a)]) {
            vertices.push(...point)
            normals.push(...normal)
        }
        indices.push(offset, offset + 1, offset + 2, offset + 2, offset + 1, offset + 3)
    }
    return {vertices, normals, indices, uv: new Float32Array(edges.size * 8), transform: new Matrix4()}
}

function selectFarMeshes(meshes, add) {
    readLod('d', (mesh, name) => {
        if (name === 'ext_body') add(createDiffuserBacking(mesh), 'BODY', 'ext_smooth_plastic')
        if (name === 'ext_headlight_detail') {
            // В LOD D фары и задние фонари слиты, а стоп-сигналы требуют отдельного материала.
            const parts = partitionMesh(mesh, (_, z) => z > 0 ? 'front' : 'rear')
            add(parts.get('front'))
        } else if (name === '__LodGenBlack') {
            add(mesh, 'BODY', 'black')
        } else {
            add(mesh)
        }
    })

    for (const mesh of meshes) {
        const name = materialName(mesh.material, mesh.name)
        if (name === 'ext_plate' && mesh.name === 'plate_front.001') {
            // Бампер LOD D выступает над верхней кромкой заднего номера на 2,5 мм.
            const vertices = mesh.vertices.slice()
            for (let i = 2; i < vertices.length; i += 3) vertices[i] -= .005
            add({...mesh, vertices})
        } else if (['ext_headlight_detail', 'brake_lights', 'ext_glass_windows', 'ext_plate'].includes(name)) {
            add(mesh)
        }
    }
}

function removeDuplicateFaces({positions, indices}) {
    const vertices = new Map()
    const ids = new Uint32Array(positions.length / 3)
    for (let i = 0; i < positions.length; i += 3) {
        const point = positions.subarray(i, i + 3)
        const key = Array.from(point, v => Math.round(v * positionPrecision)).join(',')
        if (!vertices.has(key)) vertices.set(key, vertices.size)
        ids[i / 3] = vertices.get(key)
    }

    // Обратная сторона панели должна сохраниться даже при совпадении всех трёх вершин.
    const faces = new Set()
    let count = 0
    for (let i = 0; i < indices.length; i += 3) {
        const a = ids[indices[i]]
        const b = ids[indices[i + 1]]
        const c = ids[indices[i + 2]]
        if (a === b || a === c || b === c) continue
        const key = a < b && a < c ? [a, b, c] : b < c ? [b, c, a] : [c, a, b]
        const face = key.join(',')
        if (faces.has(face)) continue
        faces.add(face)
        indices.copyWithin(count, i, i + 3)
        count += 3
    }
    return indices.subarray(0, count)
}

function exportLod({meshes, transforms}, exteriorMaterials, far) {
    const glb = new Glb()
    const groups = far
        ? new Map([['BODY', {node: glb.addNode('BODY'), fromWorld: toCar, batches: new Map()}]])
        : createGroups(glb, transforms, 'LR')
    const materials = new Map()
    function add(mesh, parent = groupName(mesh), name = materialName(mesh.material, mesh.name)) {
        if (!materials.has(name)) {
            const material = exteriorMaterials.find(m => m.name === name)
            if (!material) throw new Error(`В основной модели GR86 нет материала ${name}`)
            const index = glb.materials.push({name}) - 1
            materials.set(name, {index, normalMap: material.normalTexture})
        }
        const {batches} = groups.get(parent)
        if (!batches.has(name)) batches.set(name, [])
        batches.get(name).push(mesh)
    }

    if (far) selectFarMeshes(meshes, add)
    else selectDistantMeshes(meshes, exteriorMaterials, add)

    let triangles = 0
    let calls = 0
    for (const [parent, {node, fromWorld, batches}] of groups) {
        let required = ['int_smooth_plastic']
        if (parent === 'BODY') required = ['ext_body', 'ext_glass_windows', 'ext_plate', 'brake_lights']
        if (parent.startsWith('HUB_')) required = ['caliper']
        if (parent.startsWith('WHEEL_')) required = ['ext_tyre', 'ext_rim_black', 'disk']
        for (const name of required) {
            if (!batches.has(name)) throw new Error(`В узле ${parent} нет материала ${name}`)
        }
        for (const [name, parts] of batches) {
            const {index, normalMap} = materials.get(name)
            const merged = merge(parts, fromWorld, normalMap, far ? 0 : .005)
            merged.indices = removeDuplicateFaces(merged)
            const geometry = optimize(merged, false)
            glb.addMesh(node, index, geometry)
            triangles += geometry.indices.length / 3
            calls++
        }
    }
    const data = glb.serialize()
    const filename = far ? 'far.glb' : 'distant.glb'
    console.log(filename, {bytes: data.length, triangles, calls})
    return {path: resolve(target, filename), data}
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
const distant = exportLod(car, exterior.materials, false)
const far = exportLod(car, exterior.materials, true)
save(process.argv.includes('--distant') ? [distant, far] : [exterior, exportModel(car, true), distant, far])
