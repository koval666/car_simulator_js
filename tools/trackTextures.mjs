import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MeshoptEncoder } from 'meshoptimizer/encoder'
import { decodeImage, parseDDSHeader } from 'dds-ktx-parser'
import jpeg from 'jpeg-js'
import { Matrix3, Vector3 } from 'three'
import { PNG } from 'pngjs'

const size = 256

export function decode(bytes, level = 0) {
    if (bytes[0] === 255 && bytes[1] === 216) return jpeg.decode(bytes)
    if (bytes[0] === 137) return PNG.sync.read(bytes)
    const info = parseDDSHeader(bytes)
    if (!info) throw new Error('Неподдерживаемый формат текстуры KN5')
    const layer = info.layers[level]
    if (!layer) throw new Error('Нет уровня DDS ' + level)
    return {...layer.shape, data: decodeImage(bytes, info.format, layer)}
}

function fitImage(image, limit) {
    let {width, height, data} = image
    while (Math.max(width, height) > limit && width % 2 === 0 && height % 2 === 0) {
        for (let y = 0; y < height; y += 2) {
            for (let x = 0; x < width; x += 2) {
                for (let c = 0; c < 4; c++) {
                    const i = (y * width + x) * 4 + c
                    const j = i + width * 4
                    data[y * width + x * 2 + c] = (data[i] + data[i + 4] + data[j] + data[j + 4] + 2) >> 2
                }
            }
        }
        width /= 2
        height /= 2
    }
    return {width, height, data: data.subarray(0, width * height * 4)}
}

export class TrackTextures {
    constructor({asphaltLimit = Infinity, wearLevel = 0, adjustMap} = {}) {
        this.asphaltLimit = asphaltLimit
        this.wearLevel = wearLevel
        this.adjustMap = adjustMap
    }

    vertices = []
    layers = new Map()
    asphaltVertices = []
    asphaltIndices = []
    asphaltNames = []
    asphaltMaps = []
    groundNames = []
    groundMaps = []

    addAsphalt(mesh, textures = mesh.material.textures) {
        const { txDiffuse, txDetailR, txDetailNM } = textures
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

    setGroundMaterial(mesh) {
        const { txDetailR, txDetailB } = mesh.material.textures
        this.groundNames = [txDetailR, txDetailB]
    }

    register(file, mesh, foliage, masked) {
        const name = mesh.material.textures.txDiffuse
        const key = file + '/' + name + (masked ? '/mask' : '/opaque')
        if (!this.layers.has(key)) this.layers.set(key, {index: this.layers.size, name, foliage, masked})
        return this.layers.get(key).index
    }

    collect(textures) {
        if (!this.asphaltMaps.length) {
            this.asphaltMaps = this.asphaltNames.map((name, i) => {
                const bytes = textures.get(name)
                if (!bytes) throw new Error('Нет карты асфальта ' + name)
                const image = fitImage(decode(bytes, i === 0 ? this.wearLevel : 0), this.asphaltLimit)
                this.adjustMap?.(name, image.data)
                return jpeg.encode(image, [94, 85, 92][i]).data
            })
        }

        if (!this.groundMaps.length) {
            this.groundMaps = this.groundNames.map(name => {
                const bytes = textures.get(name)
                if (!bytes) throw new Error('Нет карты обочины ' + name)
                const image = decode(bytes)
                this.adjustMap?.(name, image.data)
                return jpeg.encode(image, 87).data
            })
        }

        for (const layer of this.layers.values()) {
            if (layer.image) continue
            const bytes = textures.get(layer.name)
            if (!bytes) throw new Error('Нет текстуры ' + layer.name)
            const {width, height, data} = decode(bytes)
            const image = new PNG({width: size, height: size})
            const dx = width / size, dy = height / size
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    let red = 0, green = 0, blue = 0, alpha = 0, count = 0
                    for (let v = Math.floor(y * dy); v < (y + 1) * dy; v++) {
                        for (let u = Math.floor(x * dx); u < (x + 1) * dx; u++) {
                            const i = (v * width + u) * 4
                            const weight = layer.masked ? data[i + 3] : 255
                            red += data[i] * weight
                            green += data[i + 1] * weight
                            blue += data[i + 2] * weight
                            alpha += weight
                            count++
                        }
                    }
                    const j = 4 * (y * size + x)
                    image.data[j] = Math.round(red / (alpha || 1))
                    image.data[j + 1] = Math.round(green / (alpha || 1))
                    image.data[j + 2] = Math.round(blue / (alpha || 1))
                    image.data[j + 3] = Math.round(alpha / count)
                }
            }
            layer.image = image
        }
    }

    pack(scene) {
        const vertices = Buffer.from(new Float32Array(this.vertices).buffer)
        const unique = new Map()
        const order = new Uint32Array(vertices.length / 24)
        let length = 0
        for (let i = 0; i < order.length; i++) {
            const key = vertices.toString('hex', i * 24, i * 24 + 24)
            if (!unique.has(key)) {
                unique.set(key, unique.size)
                vertices.copy(vertices, length, i * 24, i * 24 + 24)
                length += 24
            }
            order[i] = unique.get(key)
        }
        const blocks = [
            [new Float32Array(scene), 40],
            [vertices.subarray(0, length), 24],
            [order, 4],
            [new Float32Array(this.asphaltVertices), 32],
            [new Uint32Array(this.asphaltIndices), 4]
        ]
        const header = []
        const buffers = blocks.map(([data, stride]) => {
            const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            const count = bytes.length / stride
            const encoded = MeshoptEncoder.encodeGltfBuffer(bytes, count, stride, stride === 4 ? 'INDICES' : 'ATTRIBUTES')
            header.push(count, encoded.length)
            return encoded
        })
        return Buffer.concat([Buffer.from(new Uint32Array(header).buffer), ...buffers])
    }

    encodeScenery() {
        return encodeTextureArray(Array.from(this.layers.values(), layer => layer.image), size, size)
    }
}

export function encodeTextureArray(images, width, height) {
    if (images.length < 2 || images.length > 256) throw new Error('Ожидается от 2 до 256 слоёв окружения')
    const binary = 'basisu' + (process.platform === 'win32' ? '.exe' : '')
    const encoder = import.meta.resolve('@gpu-tex-enc/basis/bin/' + process.platform + '-' + process.arch + '/' + binary)
    const cwd = mkdtempSync(join(tmpdir(), 'tsukuba-'))
    try {
        const sources = images.map((image, index) => {
            const name = index + '.png'
            writeFileSync(join(cwd, name), PNG.sync.write(image))
            return name
        })
        function encode(scale) {
            const output = 'maps.ktx2'
            execFileSync(fileURLToPath(encoder), ['-ktx2', '-tex_type', '2darray', '-mipmap', '-q', '200',
                '-resample', String(width / scale), String(height / scale), '-output_file', output, ...sources], {cwd, windowsHide: true})
            return readFileSync(join(cwd, output))
        }
        return {high: encode(1), compact: encode(2)}
    } finally {
        rmSync(cwd, {recursive: true, force: true})
    }
}
