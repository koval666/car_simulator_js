import { Matrix4, Vector3 } from 'three'

export function readKn5(data, visitMesh, {details = false} = {}) {
    let offset = 6

    function uint() {
        const value = data.readUInt32LE(offset)
        offset += 4
        return value
    }

    function string() {
        const length = uint()
        const value = data.toString('utf8', offset, offset + length)
        offset += length
        return value
    }

    function vector(length) {
        const values = Array.from({length}, (_, i) => data.readFloatLE(offset + i * 4))
        offset += length * 4
        return values
    }

    function material() {
        const name = string()
        const shader = string()
        const blend = data.readUInt8(offset++)
        const alphaTest = data.readUInt8(offset++) !== 0
        const depth = uint()
        const properties = {}
        const textures = {}
        for (let i = uint(); i > 0; i--) {
            properties[string()] = vector(10)
        }
        for (let i = uint(); i > 0; i--) {
            const slot = string()
            uint()
            textures[slot] = string()
        }
        return details ? {name, shader, blend, alphaTest, depth, properties, textures} : {name, shader}
    }

    function mesh(name, active, transform, parents, enabled, skinned) {
        offset++
        const visible = data.readUInt8(offset++) !== 0
        offset++
        const stride = skinned ? 76 : 44
        if (skinned) {
            for (let i = uint(); i > 0; i--) {
                string()
                offset += 64
            }
        }
        const count = uint()
        if (offset + count * stride > data.length) throw new Error(`Неполный массив вершин ${name}`)
        const vertices = new Float64Array(count * 3)
        const u = new Float32Array(vertices.length / 3)
        const position = new Vector3()
        const normals = details && new Float32Array(vertices.length)
        const tangents = details && new Float32Array(vertices.length)
        const uv = details && new Float32Array(count * 2)
        for (let i = 0; i < vertices.length; i += 3) {
            position.set(data.readFloatLE(offset), data.readFloatLE(offset + 4), data.readFloatLE(offset + 8))
            position.applyMatrix4(transform).toArray(vertices, i)
            u[i / 3] = data.readFloatLE(offset + 24)
            if (details) {
                for (let j = 0; j < 3; j++) {
                    normals[i + j] = data.readFloatLE(offset + 12 + j * 4)
                    tangents[i + j] = data.readFloatLE(offset + 32 + j * 4)
                }
                uv[i / 3 * 2] = u[i / 3]
                uv[i / 3 * 2 + 1] = data.readFloatLE(offset + 28)
            }
            offset += stride
        }

        const length = uint()
        if (offset + length * 2 > data.length) throw new Error(`Неполный массив индексов ${name}`)
        const indices = new Uint16Array(length)
        for (let i = 0; i < indices.length; i++) {
            indices[i] = data.readUInt16LE(offset)
            if (indices[i] * 3 >= vertices.length) throw new Error(`Неверный индекс вершины ${name}`)
            offset += 2
        }
        const material = materials[uint()]
        if (!material || indices.length % 3) throw new Error(`Некорректная сетка ${name}`)
        const lodIn = skinned ? undefined : data.readFloatLE(offset + 4)
        const lodOut = skinned ? undefined : data.readFloatLE(offset + 8)
        offset += skinned ? 12 : 28
        const renderable = skinned || data.readUInt8(offset++) !== 0
        const mesh = {name, active, visible, renderable, lodIn, lodOut, vertices, u, indices, material}
        if (details) Object.assign(mesh, {parents, enabled, skinned, transform, normals, tangents, uv})
        visitMesh(mesh)
    }

    function node(parent, parentActive, parents) {
        const type = uint()
        const name = string()
        const children = uint()
        const enabled = data.readUInt8(offset++) !== 0
        const active = parentActive && enabled
        let transform = parent
        if (type === 1) {
            transform = new Matrix4().fromArray(vector(16)).premultiply(parent)
            const group = {name, active, world: transform.elements}
            transforms.push(group)
            if (details) parents = [...parents, {...group, enabled}]
        } else if (type === 2 || type === 3) {
            mesh(name, active, transform, parents, enabled, type === 3)
        } else {
            throw new Error(`Неизвестный тип узла ${type} у ${name}`)
        }
        for (let i = 0; i < children; i++) node(transform, active, parents)
    }

    const version = uint()
    if (data.toString('ascii', 0, 6) !== 'sc6969' || ![5, 6].includes(version)) {
        throw new Error('Ожидался KN5 версии 5 или 6')
    }
    if (version === 6) uint()
    const textures = uint()
    const textureData = new Map()
    for (let i = 0; i < textures; i++) {
        uint()
        const name = string()
        const length = uint()
        if (details) textureData.set(name, data.subarray(offset, offset + length))
        offset += length
    }
    const materials = Array.from({length: uint()}, material)
    const transforms = new Array()
    node(new Matrix4(), true, [])
    if (offset !== data.length) throw new Error(`Неожиданный размер KN5, прочитано ${offset} из ${data.length}`)
    const result = {version, textures, materials, transforms}
    return details ? {...result, textureData} : result
}
