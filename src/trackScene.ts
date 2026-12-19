import * as T from 'three'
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

async function buildScenery(data: Float32Array) {
    const [plain, count, layers, size] = new Uint32Array(data.buffer, 0, 4)
    const end = 4 + plain + count
    if (plain % 10 || count % 18 || end >= data.length || size !== 256 || !layers || layers > 256) {
        throw new Error('Повреждена сцена трассы')
    }

    const image = await createImageBitmap(new Blob([data.buffer.slice(end * 4) as ArrayBuffer], { type: 'image/png' }))
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    const pixels = new Uint8Array(layers * size * size * 4)
    const columns = image.width / size
    context.globalCompositeOperation = 'copy'
    for (let i = 0; i < layers; i++) {
        context.drawImage(image, i % columns * size, Math.floor(i / columns) * size, size, size, 0, 0, size, size)
        pixels.set(context.getImageData(0, 0, size, size).data, i * size * size * 4)
    }
    image.close()

    const maps = new T.DataArrayTexture(pixels, size, size, layers)
    maps.colorSpace = T.SRGBColorSpace
    maps.wrapS = maps.wrapT = T.RepeatWrapping
    maps.generateMipmaps = true
    maps.minFilter = T.LinearMipmapLinearFilter
    maps.magFilter = T.LinearFilter
    maps.anisotropy = 4
    maps.needsUpdate = true

    const vertices = new T.InterleavedBuffer(data.subarray(4 + plain, end), 6)
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.InterleavedBufferAttribute(vertices, 3, 0))
    geometry.setAttribute('layerUv', new T.InterleavedBufferAttribute(vertices, 3, 3))
    geometry.computeVertexNormals()
    const material = new T.MeshLambertMaterial({ side: T.DoubleSide, alphaTest: .4, alphaToCoverage: true })
    material.onBeforeCompile = shader => {
        shader.uniforms.trackMaps = { value: maps }
        shader.vertexShader = 'attribute vec3 layerUv; varying vec3 trackUv;\n' +
            shader.vertexShader.replace('#include <uv_vertex>', 'trackUv = layerUv;')
        shader.fragmentShader = 'uniform highp sampler2DArray trackMaps; varying vec3 trackUv;\n' +
            shader.fragmentShader.replace('#include <map_fragment>', 'diffuseColor *= texture(trackMaps, trackUv);')
    }

    const scene = new T.Group()
    scene.add(buildTrackMesh(data.subarray(4, 4 + plain)), new T.Mesh(geometry, material))
    return scene
}

export async function createTrackScene(triangles: Float32Array,
    walls: Float32Array,
    surface: TrackSurface) {

    const mesh = await buildScenery(triangles)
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

    return { mesh, heightAt, limitCamera, walls: surface.walls }
}

export type TrackScene = Awaited<ReturnType<typeof createTrackScene>>
