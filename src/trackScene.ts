import * as T from 'three'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import wrapper from 'three/examples/jsm/libs/basis/basis_transcoder.js?url'
import wasm from 'three/examples/jsm/libs/basis/basis_transcoder.wasm?url'
import type { TrackPackage, Quality } from './trackPackage'
import type { TrackSurface } from './trackSurface'

function buildTrackMesh(triangles: Float32Array) {
    const positions = new Float32Array(triangles.length / 10 * 9)
    const colors = new Float32Array(positions.length)
    const uv = new Float32Array(triangles.length / 10 * 6)
    const color = new T.Color()
    const groundColors = new Set([0x62656a, 0x81954d, 0xb8a381, 0x797a76])
    for (let i = 0, offset = 0; i < triangles.length; i += 10, offset += 9) {
        positions.set(triangles.subarray(i, i + 9), offset)
        color.setHex(triangles[i + 9])
        const ground = groundColors.has(triangles[i + 9])
        const scale = triangles[i + 9] === 0x62656a ? .33 : .14
        for (let vertex = 0; vertex < 3; vertex++) {
            const j = offset + 3 * vertex
            color.toArray(colors, j)
            if (ground) {
                uv[j / 3 * 2] = positions[j] * scale
                uv[j / 3 * 2 + 1] = positions[j + 2] * scale
            }
        }
    }
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.BufferAttribute(positions, 3))
    geometry.setAttribute('color', new T.BufferAttribute(colors, 3))
    geometry.setAttribute('uv', new T.BufferAttribute(uv, 2))
    geometry.computeVertexNormals()
    const grain = new Uint8Array(256 * 256 * 4)
    let seed = 12345
    for (let i = 0; i < grain.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        grain.fill(160 + (seed >>> 26), i, i + 3)
        grain[i + 3] = 255
    }
    const map = new T.DataTexture(grain, 256, 256)
    map.wrapS = map.wrapT = T.RepeatWrapping
    map.generateMipmaps = true
    map.minFilter = T.LinearMipmapLinearFilter
    map.magFilter = T.LinearFilter
    map.anisotropy = 4
    map.needsUpdate = true
    const material = new T.MeshLambertMaterial({ map, vertexColors: true, side: T.DoubleSide })
    material.color.setScalar(1.33)
    return new T.Mesh(geometry, material)
}

function asphaltTexture(bitmap: ImageBitmap, detail: boolean) {
    const texture = new T.Texture(bitmap)
    texture.flipY = false
    texture.anisotropy = 8
    if (detail) {
        texture.wrapS = texture.wrapT = T.RepeatWrapping
        texture.channel = 1
    } else {
        texture.colorSpace = T.SRGBColorSpace
    }
    texture.needsUpdate = true
    return texture
}

function buildAsphalt(data: Float32Array,
    indices: Uint32Array,
    maps: ImageBitmap[]) {

    const geometry = new T.BufferGeometry()
    const vertices = new T.InterleavedBuffer(data, 8)
    geometry.setIndex(new T.BufferAttribute(indices, 1))
    geometry.setAttribute('position', new T.InterleavedBufferAttribute(vertices, 3, 0))
    geometry.setAttribute('normal', new T.InterleavedBufferAttribute(vertices, 3, 3))
    geometry.setAttribute('uv', new T.InterleavedBufferAttribute(vertices, 2, 6))

    const detailUv = new Float32Array(vertices.count * 2)
    for (let i = 0; i < vertices.count; i++) {
        detailUv[2 * i] = data[8 * i] / 5
        detailUv[2 * i + 1] = -data[8 * i + 2] / 5
    }
    geometry.setAttribute('uv1', new T.BufferAttribute(detailUv, 2))

    const [map, roughnessMap, normalMap] = maps.map((image, i) => asphaltTexture(image, i > 0))
    const material = new T.MeshStandardMaterial({
        map, roughnessMap, normalMap, normalScale: new T.Vector2(.65, -.65), roughness: .79
    })
    material.color.setRGB(2.42, 2.57, 2.94)
    material.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <roughnessmap_fragment>', `
            vec3 stone = texture2D(roughnessMap, vRoughnessMapUv).rgb;
            float rubber = 1.0 - smoothstep(0.05, 0.11, diffuseColor.g);
            diffuseColor.rgb *= mix(vec3(1.0), stone * 3.65, 0.7);
            float roughnessFactor = clamp(roughness - 0.14 * rubber + (stone.g - 0.27) * 0.42, 0.56, 0.96);
        `)
    }
    return new T.Mesh(geometry, material)
}

async function decodeGeometry(buffer: ArrayBuffer) {
    await MeshoptDecoder.ready
    const header = new Uint32Array(buffer, 0, 10)
    let offset = header.byteLength
    let field = 0
    function block(stride: number) {
        const count = header[field++]
        const length = header[field++]
        if (!count || count * stride > 64 * 1024 * 1024 || !length || offset + length > buffer.byteLength) {
            throw new Error('Повреждена геометрия трассы')
        }
        const bytes = new Uint8Array(count * stride)
        MeshoptDecoder.decodeGltfBuffer(bytes, count, stride, new Uint8Array(buffer, offset, length),
            stride === 4 ? 'INDICES' : 'ATTRIBUTES')
        offset += length
        return bytes.buffer
    }
    const plain = new Float32Array(block(40))
    const unique = new Float32Array(block(24))
    const order = new Uint32Array(block(4))
    const road = new Float32Array(block(32))
    const indices = new Uint32Array(block(4))
    if (offset !== buffer.byteLength || indices.length % 3 || order.length % 3 ||
        order.length > 3000000 || indices.some(i => i >= road.length / 8)) {
        throw new Error('Неверные индексы трассы')
    }

    const scenery = new Float32Array(order.length * 6)
    for (let i = 0; i < order.length; i++) {
        const start = order[i] * 6
        if (start >= unique.length) throw new Error('Неверный индекс окружения')
        for (let j = 0; j < 6; j++) scenery[i * 6 + j] = unique[start + j]
    }
    return { plain, road, indices, scenery }
}

export async function decodeScenery(buffer: ArrayBuffer, renderer: T.WebGLRenderer) {
    const manager = new T.LoadingManager()
    manager.setURLModifier(path => path.endsWith('.wasm') ? wasm : wrapper)
    const loader = new KTX2Loader(manager).detectSupport(renderer)
    try {
        const maps = await new Promise<T.CompressedTexture>((resolve, reject) => loader.parse(buffer, resolve, reject))
        if (!(maps instanceof T.CompressedArrayTexture)) {
            maps.dispose()
            throw new Error('Ожидался массив текстур окружения')
        }
        maps.colorSpace = T.SRGBColorSpace
        maps.wrapS = maps.wrapT = T.RepeatWrapping
        maps.anisotropy = 4
        return maps
    } finally {
        loader.dispose()
    }
}

function buildScenery(data: Float32Array, maps: T.CompressedArrayTexture) {
    const sampler = { value: maps }
    const vertices = new T.InterleavedBuffer(data, 6)
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.InterleavedBufferAttribute(vertices, 3, 0))
    geometry.setAttribute('layerUv', new T.InterleavedBufferAttribute(vertices, 3, 3))
    geometry.computeVertexNormals()
    const material = new T.MeshLambertMaterial({ side: T.DoubleSide, alphaTest: .4, alphaToCoverage: true })
    material.onBeforeCompile = shader => {
        shader.uniforms.trackMaps = sampler
        shader.vertexShader = 'attribute vec3 layerUv; varying vec3 trackUv;\n' +
            shader.vertexShader.replace('#include <uv_vertex>', 'trackUv = layerUv;')
        shader.fragmentShader = 'uniform highp sampler2DArray trackMaps; varying vec3 trackUv;\n' +
            shader.fragmentShader.replace('#include <map_fragment>', 'diffuseColor *= texture(trackMaps, trackUv);')
    }

    return { mesh: new T.Mesh(geometry, material), sampler }
}

export async function createTrackScene(data: TrackPackage,
    surface: TrackSurface,
    renderer: T.WebGLRenderer,
    quality: Quality,
    signal: AbortSignal) {
    const { plain, road, indices, scenery } = await decodeGeometry(data.scene)
    signal.throwIfAborted()
    const maps = await decodeScenery(data.scenery, renderer)
    const images: ImageBitmap[] = []
    const mesh = new T.Group()
    function dispose() {
        for (const image of images) image.close()
        for (const child of mesh.children) {
            if (!(child instanceof T.Mesh)) continue
            child.geometry.dispose()
            child.material.map?.dispose()
            child.material.normalMap?.dispose()
            child.material.roughnessMap?.dispose()
            child.material.dispose()
        }
    }

    let surroundings: ReturnType<typeof buildScenery>
    try {
        signal.throwIfAborted()
        surroundings = buildScenery(scenery, maps)
        mesh.add(surroundings.mesh)
        for (const buffer of data.asphalt) {
            signal.throwIfAborted()
            images.push(await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' }))
        }
        signal.throwIfAborted()
        mesh.add(buildTrackMesh(plain))
        mesh.add(buildAsphalt(road, indices, images))
    } catch (error) {
        maps.dispose()
        dispose()
        throw error
    }

    const walls = data.walls
    const barriers = new T.BufferGeometry()
    barriers.setAttribute('position', new T.BufferAttribute(walls, 3))
    const fence = new T.Mesh(barriers, new T.MeshBasicMaterial({ side: T.DoubleSide }))
    const caster = new T.Raycaster()
    const hits: T.Intersection[] = []
    const heightAt = surface.heightAt.bind(surface)

    function limitCamera(eye: T.Vector3, target: T.Vector3) {
        const { origin, direction } = caster.ray
        origin.copy(target)
        origin.y += .56
        direction.subVectors(eye, origin)
        caster.far = direction.length()
        direction.normalize()
        hits.length = 0
        caster.intersectObject(fence, false, hits)
        if (hits.length) {
            const reach = Math.max(.1, hits[0].distance - .3)
            eye.copy(origin).addScaledVector(direction, reach)
            eye.y = origin.y + Math.sqrt(caster.far ** 2 - reach ** 2 * (1 - direction.y ** 2))
        }
        eye.y = Math.max(eye.y, heightAt(eye.x, eye.z) + .3)
    }

    return {
        mesh, heightAt, limitCamera, walls: surface.walls, quality,
        replaceScenery(next: T.CompressedArrayTexture, level: Quality) {
            surroundings.sampler.value.dispose()
            surroundings.sampler.value = next
            this.quality = level
        },
        dispose() {
            surroundings.sampler.value.dispose()
            barriers.dispose()
            fence.material.dispose()
            dispose()
        }
    }
}

export type TrackScene = Awaited<ReturnType<typeof createTrackScene>>
