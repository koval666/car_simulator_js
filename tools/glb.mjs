import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MeshoptEncoder } from 'meshoptimizer'
import { Box3 } from 'three'

const compression = 'EXT_meshopt_compression'
const quantization = 'KHR_mesh_quantization'

function padding(length, fill = 0) {
    return Buffer.alloc((4 - length % 4) % 4, fill)
}

function words(...values) {
    const data = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => data.writeUInt32LE(value, i * 4))
    return data
}

export class Glb {
    #chunks = new Array()
    #binary = {byteLength: 0}
    #decoded = {byteLength: 0, extensions: {[compression]: {fallback: true}}}
    #scene = {nodes: new Array()}
    #nodes = new Array()
    #meshes = new Array()
    #views = new Array()
    #accessors = new Array()
    #images = new Array()
    #textures = new Array()
    materials = new Array()

    #append(data) {
        const byteOffset = this.#binary.byteLength
        const pad = padding(data.byteLength)
        this.#chunks.push(data, pad)
        this.#binary.byteLength += data.byteLength + pad.length
        return {buffer: 0, byteOffset, byteLength: data.byteLength}
    }

    addTexture(name, data, mimeType) {
        if (!data.length || !['image/jpeg', 'image/png'].includes(mimeType)) {
            throw new Error(`Некорректная текстура ${name} (${mimeType})`)
        }
        const bufferView = this.#views.push(this.#append(data)) - 1
        const source = this.#images.push({name, bufferView, mimeType}) - 1
        return this.#textures.push({source}) - 1
    }

    #accessor(data, count, descriptor, mode = 'ATTRIBUTES', filter = 'NONE') {
        const byteStride = data.byteLength / count
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        const encoded = MeshoptEncoder.encodeGltfBuffer(bytes, count, byteStride, mode)
        const extension = {...this.#append(encoded), byteStride, count, mode, filter: filter === 'NONE' ? undefined : filter}
        const byteOffset = this.#decoded.byteLength
        this.#decoded.byteLength += bytes.length + padding(bytes.length).length
        const view = {
            buffer: 1, byteOffset, byteLength: bytes.length,
            extensions: {[compression]: extension},
            byteStride: mode === 'ATTRIBUTES' ? byteStride : undefined,
        }
        const bufferView = this.#views.push(view) - 1
        return this.#accessors.push({bufferView, count, ...descriptor}) - 1
    }

    #direction(vectors, type) {
        const count = vectors.length / 4
        const packed = MeshoptEncoder.encodeFilterOct(vectors, count, 8, 12)
        const format = {type, componentType: 5122, normalized: true}
        return this.#accessor(packed, count, format, 'ATTRIBUTES', 'OCTAHEDRAL')
    }

    addNode(name, parent, transform = {}) {
        const node = {name, ...transform}
        const index = this.#nodes.push(node) - 1
        if (parent) (parent.children ??= []).push(index)
        else this.#scene.nodes.push(index)
        return node
    }

    addMesh(parent, material, geometry, name = `${parent.name}_${this.#meshes.length}`, extras = {}) {
        const {positions, normals, tangents, uv, indices} = geometry
        const count = positions.length / 3
        const {min, max} = new Box3().setFromArray(positions)
        const attributes = {
            POSITION: this.#accessor(positions, count, {
                type: 'VEC3', componentType: 5126, min: min.toArray(), max: max.toArray(),
            }),
            NORMAL: this.#direction(normals, 'VEC3'),
            TEXCOORD_0: this.#accessor(uv, count, {type: 'VEC2', componentType: 5126}),
            TANGENT: tangents ? this.#direction(tangents, 'VEC4') : undefined,
        }

        const format = {type: 'SCALAR', componentType: indices.BYTES_PER_ELEMENT === 2 ? 5123 : 5125}
        const index = this.#accessor(indices, indices.length, format, 'TRIANGLES')
        const primitive = {attributes, indices: index, material}
        const mesh = this.#meshes.push({primitives: [primitive]}) - 1
        this.addNode(name, parent, {mesh, extras: Object.keys(extras).length ? extras : undefined})
    }

    serialize() {
        const extensionsRequired = [compression, quantization]
        const extensionsUsed = new Set(extensionsRequired)
        const document = {
            asset: {version: '2.0'}, scene: 0, scenes: [this.#scene],
            nodes: this.#nodes, meshes: this.#meshes, materials: this.materials,
            textures: this.#textures.length ? this.#textures : undefined,
            images: this.#images.length ? this.#images : undefined,
            accessors: this.#accessors, bufferViews: this.#views,
            buffers: [this.#binary, this.#decoded], extensionsRequired,
        }
        JSON.stringify(this.materials, (key, value) => {
            if (key === 'extensions') Object.keys(value).forEach(name => extensionsUsed.add(name))
            if (key === 'index' && !this.#textures[value]) throw new Error(`Нет текстуры №${value}`)
            return value
        })
        const json = Buffer.from(JSON.stringify({...document, extensionsUsed: [...extensionsUsed]}))
        const pad = padding(json.length, 32)
        const jsonLength = json.length + pad.length
        const binaryLength = this.#binary.byteLength
        const header = words(0x46546c67, 2, 28 + jsonLength + binaryLength, jsonLength, 0x4e4f534a)
        return Buffer.concat([header, json, pad, words(binaryLength, 0x004e4942), ...this.#chunks])
    }
}

export function saveModels(target, models) {
    mkdirSync(target, {recursive: true})
    const staging = mkdtempSync(resolve(target, '.export-'))
    const files = models.map(({name, data}, i) => ({path: resolve(target, name), data, temp: resolve(staging, String(i))}))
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
