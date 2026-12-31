import { Matrix3, Vector3 } from 'three'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'

export const positionPrecision = 65536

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

export function merge(meshes, normalMap) {
    const count = meshes.reduce((sum, m) => sum + m.mesh.vertices.length / 3, 0)
    const positions = new Float32Array(count * 3)
    const normals = new Float32Array(count * 4)
    const tangents = normalMap && new Float32Array(count * 4)
    const uv = new Float32Array(count * 2)
    const indices = new Uint32Array(meshes.reduce((sum, m) => sum + m.mesh.indices.length, 0))
    const v = new Vector3()
    const n = new Vector3()
    let start = 0
    let index = 0
    for (const {mesh, local} of meshes) {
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

export function optimize(geometry, simplification) {
    const {positions, normals, tangents, uv} = geometry
    let {indices} = geometry
    if (simplification && indices.length > (simplification.minIndices ?? 300)) {
        const {fraction, error, flags, normalWeight = .002} = simplification
        const target = Math.floor(indices.length * fraction / 3) * 3
        const [simplified] = MeshoptSimplifier.simplifyWithAttributes(
            indices, positions, 3, normals, 4, [normalWeight, normalWeight, normalWeight, 0], null,
            target, error, ['ErrorAbsolute', ...flags]
        )
        if (simplified.length) indices = simplified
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

export function removeDuplicateFaces({positions, indices}) {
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
