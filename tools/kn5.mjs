import { Matrix4, Vector3 } from 'three'

export function readKn5(data, visitMesh) {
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
        offset += 6
        for (let i = uint(); i > 0; i--) {
            string()
            offset += 40
        }
        for (let i = uint(); i > 0; i--) {
            string()
            uint()
            string()
        }
        return {name, shader}
    }

    function mesh(name, active, transform) {
        offset++
        const visible = data.readUInt8(offset++) !== 0
        offset++
        const count = uint()
        if (offset + count * 44 > data.length) throw new Error(`Неполный массив вершин ${name}`)
        const vertices = new Float64Array(count * 3)
        const u = new Float32Array(vertices.length / 3)
        const position = new Vector3()
        for (let i = 0; i < vertices.length; i += 3) {
            position.set(data.readFloatLE(offset), data.readFloatLE(offset + 4), data.readFloatLE(offset + 8))
            position.applyMatrix4(transform).toArray(vertices, i)
            u[i / 3] = data.readFloatLE(offset + 24)
            offset += 44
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
        offset += 28
        const renderable = data.readUInt8(offset++) !== 0
        visitMesh({name, active, visible, renderable, vertices, u, indices, material})
    }

    function node(parent, enabled) {
        const type = uint()
        const name = string()
        const children = uint()
        const active = data.readUInt8(offset++) !== 0 && enabled
        let transform = parent
        if (type === 1) {
            transform = new Matrix4().fromArray(vector(16)).premultiply(parent)
            transforms.push({name, active, world: transform.elements})
        } else if (type === 2) {
            mesh(name, active, transform)
        } else {
            throw new Error(`Неизвестный тип узла ${type} у ${name}`)
        }
        for (let i = 0; i < children; i++) node(transform, active)
    }

    const version = uint()
    if (data.toString('ascii', 0, 6) !== 'sc6969' || ![5, 6].includes(version)) {
        throw new Error('Ожидался KN5 версии 5 или 6')
    }
    if (version === 6) uint()
    const textures = uint()
    for (let i = 0; i < textures; i++) {
        uint()
        string()
        const length = uint()
        offset += length
    }
    const materials = Array.from({length: uint()}, material)
    const transforms = []
    node(new Matrix4(), true)
    if (offset !== data.length) throw new Error(`Неожиданный размер KN5, прочитано ${offset} из ${data.length}`)
    return {version, textures, materials, transforms}
}
