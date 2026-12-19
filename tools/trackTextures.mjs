import { decodeImage, parseDDSHeader } from 'dds-ktx-parser'
import jpeg from 'jpeg-js'
import { Matrix3, Vector3 } from 'three'
import { PNG } from 'pngjs'

const size = 256
const columns = 8

function decode(bytes) {
    if (bytes[0] === 137) return PNG.sync.read(bytes)
    const info = parseDDSHeader(bytes)
    return {...info.shape, data: decodeImage(bytes, info.format, info.layers[0])}
}

export class TrackTextures {
    vertices = []
    layers = new Map()
    asphaltVertices = []
    asphaltIndices = []
    asphaltNames = []
    asphaltMaps = []

    addAsphalt(mesh) {
        const { txDiffuse, txDetailR, txDetailNM } = mesh.material.textures
        const names = [txDiffuse, txDetailR, txDetailNM]
        if (this.asphaltNames.length && names.some((name, i) => name !== this.asphaltNames[i])) {
            throw new Error('Для полотна и пит-лейна ожидается одинаковый набор карт асфальта')
        }
        this.asphaltNames = names

        const base = this.asphaltVertices.length / 8
        const transform = new Matrix3().getNormalMatrix(mesh.transform)
        const normal = new Vector3()
        for (let i = 0; i < mesh.vertices.length / 3; i++) {
            normal.fromArray(mesh.normals, i * 3).applyNormalMatrix(transform)
            this.asphaltVertices.push(mesh.vertices[i * 3], mesh.vertices[i * 3 + 1], mesh.vertices[i * 3 + 2],
                normal.x, normal.y, normal.z, mesh.uv[i * 2], mesh.uv[i * 2 + 1])
        }
        for (const index of mesh.indices) this.asphaltIndices.push(base + index)
    }

    register(file, mesh, foliage) {
        const name = mesh.material.textures.txDiffuse
        const key = file + '/' + name
        if (!this.layers.has(key)) this.layers.set(key, {index: this.layers.size, name, foliage})
        return this.layers.get(key).index
    }

    collect(textures) {
        if (!this.asphaltMaps.length) {
            this.asphaltMaps = this.asphaltNames.map((name, i) => {
                const bytes = textures.get(name)
                if (!bytes) throw new Error('Нет карты асфальта ' + name)
                return jpeg.encode(decode(bytes), [94, 85, 92][i]).data
            })
        }

        for (const layer of this.layers.values()) {
            if (layer.image) continue
            const bytes = textures.get(layer.name)
            if (!bytes) throw new Error('Нет текстуры ' + layer.name)
            const {width, height, data} = decode(bytes)
            const image = new PNG({width: size, height: size})
            for (let y = 0; y < size; y++) {
                const row = Math.floor((y + .5) * height / size)
                for (let x = 0; x < size; x++) {
                    const i = 4 * (row * width + Math.floor((x + .5) * width / size))
                    const j = 4 * (y * size + x)
                    for (let k = 0; k < 3; k++) image.data[j + k] = data[i + k] & 252
                    image.data[j + 3] = layer.foliage ? data[i + 3] : 255
                }
            }
            layer.image = image
        }
    }

    pack(scene) {
        const atlas = new PNG({width: columns * size, height: Math.ceil(this.layers.size / columns) * size})
        for (const {index, image} of this.layers.values()) {
            PNG.bitblt(image, atlas, 0, 0, size, size, index % columns * size, Math.floor(index / columns) * size)
        }
        if (this.asphaltMaps.length !== 3) throw new Error('Проверьте состав сеток асфальта')
        const header = new Uint32Array([scene.length, this.vertices.length, this.layers.size, size,
            this.asphaltVertices.length, this.asphaltIndices.length, ...this.asphaltMaps.map(map => map.length)])
        const bytes = Buffer.concat([
            Buffer.from(header.buffer), Buffer.from(new Float32Array(scene).buffer),
            Buffer.from(new Float32Array(this.vertices).buffer),
            Buffer.from(new Float32Array(this.asphaltVertices).buffer),
            Buffer.from(new Uint32Array(this.asphaltIndices).buffer),
            ...this.asphaltMaps, PNG.sync.write(atlas)
        ])
        return Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4)])
    }
}
