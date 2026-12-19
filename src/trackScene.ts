import * as T from 'three'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import wrapper from 'three/examples/jsm/libs/basis/basis_transcoder.js?url'
import wasm from 'three/examples/jsm/libs/basis/basis_transcoder.wasm?url'
import type { TrackPackage, Quality } from './trackPackage'
import type { TrackSurface } from './trackSurface'

function buildTrackMesh(triangles: Float32Array, grass: T.Texture, gravel: T.Texture) {
    const positions = new Float32Array(triangles.length / 10 * 9)
    const colors = new Float32Array(positions.length)
    const terrain = new Float32Array(positions.length / 3)
    const color = new T.Color()
    const groundTypes = new Map([[0x81954d, 1], [0xb8a381, 2], [0x62656a, 3], [0x797a76, 3], [0x458e71, 3]])
    for (let i = 0, offset = 0; i < triangles.length; i += 10, offset += 9) {
        positions.set(triangles.subarray(i, i + 9), offset)
        color.setHex(triangles[i + 9])
        const kind = groundTypes.get(triangles[i + 9]) ?? 0
        for (let j = offset; j < offset + 9; j += 3) {
            color.toArray(colors, j)
            terrain[j / 3] = kind
        }
    }
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.BufferAttribute(positions, 3))
    geometry.setAttribute('color', new T.BufferAttribute(colors, 3))
    geometry.setAttribute('terrain', new T.BufferAttribute(terrain, 1))
    geometry.computeVertexNormals()
    const material = new T.MeshLambertMaterial({ vertexColors: true, side: T.DoubleSide })
    material.onBeforeCompile = shader => {
        shader.uniforms.grassDetail = { value: grass }
        shader.uniforms.gravelDetail = { value: gravel }
        shader.vertexShader = 'attribute float terrain; varying vec3 ground;\n' +
            shader.vertexShader.replace('#include <begin_vertex>', `
                #include <begin_vertex>
                ground = vec3(position.xz, terrain);
            `)
        shader.fragmentShader = `
            varying vec3 ground;
            uniform sampler2D grassDetail;
            uniform sampler2D gravelDetail;
        ` + shader.fragmentShader.replace('#include <color_fragment>', `
            #include <color_fragment>
            vec2 p = ground.xy;
            vec2 rotated = mat2(.8, -.6, .6, .8) * p;
            if (ground.z > .5 && ground.z < 1.5) {
                vec3 blades = texture2D(grassDetail, p / 5.0).rgb;
                float patchTone = texture2D(grassDetail, rotated / 38.0).g;
                float dry = smoothstep(.12, .26, patchTone);
                vec3 tint = mix(vec3(.57, .68, .77), vec3(.94, .83, .80), dry);
                diffuseColor.rgb *= tint * mix(vec3(1.), clamp(blades / vec3(.162, .19, .076), .35, 1.85), .67);
            } else if (ground.z > 1.5 && ground.z < 2.5) {
                vec3 stones = texture2D(gravelDetail, p / 6.0).rgb;
                float dust = texture2D(gravelDetail, rotated / 27.0).r;
                diffuseColor.rgb *= clamp(stones / vec3(.34, .32, .255), .28, 1.9) * (.64 + dust);
            } else if (ground.z > 2.5) {
                diffuseColor.rgb *= .72 + texture2D(gravelDetail, p / 3.0).r * .8;
            }
        `)
    }
    return new T.Mesh(geometry, material)
}

function trackTexture(bitmap: ImageBitmap, detail: boolean) {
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
    maps: T.Texture[]) {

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

    const [map, roughnessMap, normalMap] = maps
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

function buildScenery(data: Float32Array, maps: T.CompressedArrayTexture, foliageStart: number) {
    const sampler = { value: maps }
    const vertices = new T.InterleavedBuffer(data, 6)
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.InterleavedBufferAttribute(vertices, 3, 0))
    geometry.setAttribute('layerUv', new T.InterleavedBufferAttribute(vertices, 3, 3))
    geometry.computeVertexNormals()
    const material = new T.MeshLambertMaterial({ side: T.DoubleSide, alphaTest: .4, alphaToCoverage: true })
    const depth = new T.MeshDepthMaterial({ depthPacking: T.RGBADepthPacking, side: T.DoubleSide })
    const bindLayers: T.MeshLambertMaterial['onBeforeCompile'] = shader => {
        shader.uniforms.trackMaps = sampler
        shader.vertexShader = 'attribute vec3 layerUv; varying vec3 trackUv;\n' +
            shader.vertexShader.replace('#include <uv_vertex>', 'trackUv = layerUv;')
        shader.fragmentShader = 'uniform highp sampler2DArray trackMaps; varying vec3 trackUv;\n' +
            shader.fragmentShader.replace('#include <map_fragment>', `
                vec4 texel = texture(trackMaps, trackUv);
                if (texel.a < .36) discard;
                diffuseColor *= texel;
            `)
    }

    depth.onBeforeCompile = bindLayers
    material.onBeforeCompile = (shader, renderer) => {
        bindLayers(shader, renderer)
        shader.uniforms.firstTree = { value: foliageStart }
        shader.fragmentShader = 'uniform float firstTree;\n' +
            shader.fragmentShader.replace('#include <normal_fragment_begin>', `
                #include <normal_fragment_begin>
                if (trackUv.z >= firstTree) {
                    normal = normalize(mat3(viewMatrix) * vec3(0., 1., 0.) + .18 * normal);
                    diffuseColor.rgb *= vec3(.92, 1.05, .90) * mix(.66, 1.04, smoothstep(.0, .78, trackUv.y));
                }
            `)
    }
    const mesh = new T.Mesh(geometry, material)
    mesh.customDepthMaterial = depth
    return { mesh, sampler }
}

function addDaylight(group: T.Group, road: Float32Array) {
    const bounds = new T.Box3()
    const point = new T.Vector3()
    for (let i = 0; i < road.length; i += 8) bounds.expandByPoint(point.fromArray(road, i))
    const sun = new T.DirectionalLight(0xffebce, 2.45)
    const radius = bounds.getBoundingSphere(new T.Sphere()).radius + 35
    bounds.getCenter(sun.target.position)
    sun.position.set(-.62, .83, .55).normalize().multiplyScalar(radius * 1.5).add(sun.target.position)
    sun.castShadow = true
    const shadow = sun.shadow
    shadow.camera = new T.OrthographicCamera(-radius, radius, radius, -radius, 1, radius * 3)
    shadow.mapSize.set(2048, 2048)
    shadow.bias = -.00032
    shadow.normalBias = .12
    shadow.autoUpdate = false
    shadow.needsUpdate = true
    shadow.intensity = .72
    group.add(sun, sun.target, new T.HemisphereLight(0xd7ebff, 0xa69c83, 1.6))

    const sky = new T.Mesh(new T.SphereGeometry(1, 32, 16), new T.ShaderMaterial({
        side: T.BackSide, depthWrite: false,
        vertexShader: `
            varying vec3 direction;
            void main() {
                direction = position;
                gl_Position = (projectionMatrix * vec4(mat3(viewMatrix) * position, 1.)).xyww;
            }
        `,
        fragmentShader: `
            varying vec3 direction;
            void main() {
                vec3 ray = normalize(direction);
                vec3 color = mix(vec3(.71, .82, .91), vec3(.105, .355, .71), smoothstep(-.06, .52, ray.y));
                float glow = max(dot(ray, normalize(vec3(-.62, .83, .55))), 0.);
                gl_FragColor = vec4(color + vec3(1., .83, .56) * pow(glow, 12.) * .48, 1.);
                #include <colorspace_fragment>
            }
        `
    }))
    sky.frustumCulled = false
    sky.renderOrder = 100
    group.add(sky)
    return shadow
}

export async function createTrackScene(data: TrackPackage,
    surface: TrackSurface,
    renderer: T.WebGLRenderer,
    quality: Quality,
    signal: AbortSignal) {
    const { plain, road, indices, scenery } = await decodeGeometry(data.scene)
    signal.throwIfAborted()
    const maps = await decodeScenery(data.scenery, renderer)
    const textures: T.Texture[] = []
    const mesh = new T.Group()
    function dispose() {
        for (const texture of textures) {
            texture.image.close()
            texture.dispose()
        }
        for (const child of mesh.children) {
            if (!(child instanceof T.Mesh)) continue
            child.geometry.dispose()
            child.customDepthMaterial?.dispose()
            child.material.dispose()
        }
    }

    let surroundings: ReturnType<typeof buildScenery>
    try {
        signal.throwIfAborted()
        surroundings = buildScenery(scenery, maps, data.manifest.foliageStart)
        mesh.add(surroundings.mesh)
        for (const buffer of data.textures) {
            signal.throwIfAborted()
            const image = await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' })
            textures.push(trackTexture(image, textures.length > 0))
        }
        signal.throwIfAborted()
        const ground = buildTrackMesh(plain, textures[3], textures[4])
        const asphalt = buildAsphalt(road, indices, textures)
        ground.castShadow = surroundings.mesh.castShadow = true
        ground.receiveShadow = surroundings.mesh.receiveShadow = asphalt.receiveShadow = true
        mesh.add(ground, asphalt)
    } catch (error) {
        maps.dispose()
        dispose()
        throw error
    }

    const shadow = addDaylight(mesh, road)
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
            shadow.needsUpdate = true
            this.quality = level
        },
        dispose() {
            surroundings.sampler.value.dispose()
            shadow.dispose()
            barriers.dispose()
            fence.material.dispose()
            dispose()
        }
    }
}

export type TrackScene = Awaited<ReturnType<typeof createTrackScene>>
