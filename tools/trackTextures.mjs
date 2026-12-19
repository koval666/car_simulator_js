import { decodeImage, parseDDSHeader } from 'dds-ktx-parser'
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

    register(file, mesh, foliage) {
        const name = mesh.material.textures.txDiffuse
        const key = file + '/' + name
        if (!this.layers.has(key)) this.layers.set(key, {index: this.layers.size, name, foliage})
        return this.layers.get(key).index
    }

    collect(textures) {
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
        const header = new Uint32Array([scene.length, this.vertices.length, this.layers.size, size])
        const bytes = Buffer.concat([
            Buffer.from(header.buffer), Buffer.from(new Float32Array(scene).buffer),
            Buffer.from(new Float32Array(this.vertices).buffer), PNG.sync.write(atlas)
        ])
        return Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4)])
    }
}
