import * as T from 'three'
import { createFloorReflections } from './floorReflections'
import { shadowLength, shadowScale, shadowWidth } from '../vehicle/dimensions'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import wrapper from 'three/examples/jsm/libs/basis/basis_transcoder.js?url'
import wasm from 'three/examples/jsm/libs/basis/basis_transcoder.wasm?url'
import type { TrackPackage, Quality } from '../../world/tracks/trackPackage'
import type { TrackSurface } from '../../world/tracks/trackSurface'

type ContactShadows = {
    local: T.Matrix4
    remote: T.Matrix4[]
    opacity: T.Vector2
}

export function createContactShadows() {
    const scale = new T.Vector3()
    const local = new T.Matrix4().multiplyScalar(0)
    const remote = [new T.Matrix4(), new T.Matrix4()]
    const opacity = new T.Vector2()
    type Opponent = { car: T.Object3D, opacity: number, shadowScale: T.Vector3 }
    function update(car: T.Object3D, opponents: (Opponent | undefined)[]) {
        scale.set(...shadowScale())
        local.compose(car.position, car.quaternion, scale).invert()
        let nearest: Opponent | undefined
        let second: Opponent | undefined
        let firstDistance = Infinity
        let secondDistance = Infinity
        for (const opponent of opponents) {
            if (!opponent?.opacity) continue
            const distance = car.position.distanceToSquared(opponent.car.position)
            if (distance < firstDistance) {
                second = nearest
                secondDistance = firstDistance
                nearest = opponent
                firstDistance = distance
            } else if (distance < secondDistance) {
                second = opponent
                secondDistance = distance
            }
        }
        for (let i = 0; i < remote.length; i++) {
            const opponent = i === 0 ? nearest : second
            opacity.setComponent(i, opponent?.opacity ?? 0)
            if (!opponent?.opacity) continue
            remote[i].compose(opponent.car.position, opponent.car.quaternion, opponent.shadowScale).invert()
        }
    }
    return { local, remote, opacity, update }
}

export function projectContactShadow(shader: T.WebGLProgramParametersWithUniforms, shadows: ContactShadows) {
    shader.uniforms.worldToCar = { value: shadows.local }
    shader.uniforms.worldToFirstOpponent = { value: shadows.remote[0] }
    shader.uniforms.worldToSecondOpponent = { value: shadows.remote[1] }
    shader.uniforms.opponentOpacity = { value: shadows.opacity }
    const varyings = 'varying vec4 contactPoint, firstOpponentPoint, secondOpponentPoint; uniform vec2 opponentOpacity;\n'
    shader.vertexShader = varyings + 'uniform mat4 worldToCar, worldToFirstOpponent, worldToSecondOpponent;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', `
            #include <begin_vertex>
            contactPoint = worldToCar * vec4(position, 1.0);
            contactPoint.w *= abs(normal.y);
            if (opponentOpacity.x > 0.0) {
                firstOpponentPoint = worldToFirstOpponent * vec4(position, 1.0);
                firstOpponentPoint.w *= abs(normal.y);
            }
            if (opponentOpacity.y > 0.0) {
                secondOpponentPoint = worldToSecondOpponent * vec4(position, 1.0);
                secondOpponentPoint.w *= abs(normal.y);
            }
        `)
    shader.fragmentShader = varyings + `
        float contactShade(vec4 point) {
            float radius = length(point.xz / vec2(${shadowWidth / 2}, ${shadowLength / 2}));
            float shade = mix(0.813, 0.667, min(radius / 0.65, 1.0));
            shade *= 1.0 - smoothstep(0.65, 1.0, radius);
            shade *= 1.0 - smoothstep(0.25, 0.65, abs(point.y));
            return shade * smoothstep(0.3, 0.6, point.w);
        }
    ` + shader.fragmentShader.replace('#include <colorspace_fragment>', `
            #include <colorspace_fragment>
            float contact = contactShade(contactPoint);
            if (opponentOpacity.x > 0.0) contact = max(contact, opponentOpacity.x * contactShade(firstOpponentPoint));
            if (opponentOpacity.y > 0.0) contact = max(contact, opponentOpacity.y * contactShade(secondOpponentPoint));
            gl_FragColor.rgb *= 1.0 - contact;
        `)
}

function buildTrackMesh(triangles: Float32Array,
    grass: T.Texture,
    gravel: T.Texture,
    shadows: ContactShadows) {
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
        projectContactShadow(shader, shadows)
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
                vec2 fieldTone = texture2D(grassDetail, rotated / 38.0).rg;
                vec3 blades = mix(texture2D(grassDetail, p / 5.).rgb,
                    texture2D(grassDetail, rotated / 6.7).rgb, smoothstep(.08, .23, fieldTone.r));
                float patchTone = fieldTone.g;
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
    maps: T.Texture[],
    shadows: ContactShadows,
    reflections?: ReturnType<typeof createFloorReflections>) {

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
    if (reflections) material.customProgramCacheKey = () => 'floor-reflections'
    material.onBeforeCompile = shader => {
        projectContactShadow(shader, shadows)
        reflections?.apply(shader)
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

export async function decodeScenery(data: TrackPackage['scenery'], renderer: T.WebGLRenderer) {
    const manager = new T.LoadingManager()
    manager.setURLModifier(path => path.endsWith('.wasm') ? wasm : wrapper)
    const loader = new KTX2Loader(manager).detectSupport(renderer)
    async function decode(buffer: ArrayBuffer, wrap: T.Wrapping) {
        const maps = await new Promise<T.CompressedTexture>((resolve, reject) => loader.parse(buffer, resolve, reject))
        if (!(maps instanceof T.CompressedArrayTexture)) {
            maps.dispose()
            throw new Error('Ожидался массив текстур окружения')
        }
        maps.colorSpace = T.SRGBColorSpace
        maps.wrapS = maps.wrapT = wrap
        maps.anisotropy = 4
        return maps
    }

    let base: T.CompressedArrayTexture | undefined
    try {
        base = await decode(data.base, T.RepeatWrapping)
        const banners = data.banners && await decode(data.banners, T.ClampToEdgeWrapping)
        return { base, banners, dispose() {
            base?.dispose()
            banners?.dispose()
        } }
    } catch (error) {
        base?.dispose()
        throw error
    } finally {
        loader.dispose()
    }
}

type SceneryMaps = Awaited<ReturnType<typeof decodeScenery>>

function buildScenery(data: Float32Array,
    maps: SceneryMaps,
    { foliageStart, blendedVertices }: TrackPackage['manifest'],
    multisampled: boolean,
    groundHeight: number,
    shadows: ContactShadows) {
    const sampler = { value: maps.base }
    const banners = { value: maps.banners }
    function replaceMaps(next: SceneryMaps) {
        sampler.value = next.base
        banners.value = next.banners
    }
    const split = data.length - blendedVertices * 6
    if (split < 0) throw new Error('Неверное число полупрозрачных вершин трассы')
    function geometry(values: Float32Array) {
        const vertices = new T.InterleavedBuffer(values, 6)
        const result = new T.BufferGeometry()
        result.setAttribute('position', new T.InterleavedBufferAttribute(vertices, 3, 0))
        result.setAttribute('layerUv', new T.InterleavedBufferAttribute(vertices, 3, 3))
        result.computeVertexNormals()
        return result
    }

    const material = new T.MeshLambertMaterial({ side: T.DoubleSide, alphaToCoverage: multisampled })
    const depth = new T.MeshDepthMaterial({ depthPacking: T.RGBADepthPacking, side: T.DoubleSide })
    const bindLayers: T.MeshLambertMaterial['onBeforeCompile'] = shader => {
        shader.uniforms.trackMaps = sampler
        if (banners.value) shader.uniforms.bannerMaps = banners
        shader.vertexShader = 'attribute vec3 layerUv; varying vec3 trackUv;\n' +
            shader.vertexShader.replace('#include <uv_vertex>', 'trackUv = layerUv;')
        const bannerUniform = banners.value ? 'uniform highp sampler2DArray bannerMaps;\n' : ''
        const sample = banners.value
            ? 'trackUv.z < 0.0 ? texture(bannerMaps, vec3(trackUv.xy, -trackUv.z - 1.0)) : texture(trackMaps, trackUv)'
            : 'texture(trackMaps, trackUv)'
        shader.fragmentShader = bannerUniform + 'uniform highp sampler2DArray trackMaps; varying vec3 trackUv;\n' +
            shader.fragmentShader.replace('#include <map_fragment>', `
                vec4 texel = ${sample};
                #ifdef BLENDED_SCENERY
                    if (texel.a < .01) discard;
                #elif defined(ALPHA_TO_COVERAGE)
                    if (texel.a < .08) discard;
                #else
                    if (texel.a < .4) discard;
                #endif
                diffuseColor *= texel;
            `)
    }

    depth.onBeforeCompile = bindLayers
    if (maps.banners) {
        material.customProgramCacheKey = () => 'track-banners'
        depth.customProgramCacheKey = () => 'track-banners-depth'
    }
    material.onBeforeCompile = (shader, renderer) => {
        bindLayers(shader, renderer)
        projectContactShadow(shader, shadows)
        shader.uniforms.firstTree = { value: foliageStart }
        shader.uniforms.groundHeight = { value: groundHeight }
        shader.vertexShader = 'varying float elevation;\n' + shader.vertexShader.replace(
            '#include <begin_vertex>', '#include <begin_vertex>\n elevation = position.y;')
        shader.fragmentShader = 'uniform float firstTree, groundHeight; varying float elevation;\n' +
            shader.fragmentShader.replace('#include <normal_fragment_begin>', `
                #include <normal_fragment_begin>
                if (trackUv.z >= firstTree) {
                    normal = normalize(mat3(viewMatrix) * vec3(0., 1., 0.) + .18 * normal);
                    diffuseColor.rgb *= vec3(.91, 1.02, .88) * mix(.57, 1.13, smoothstep(0., 10., elevation - groundHeight));
                }
            `)
    }
    const mesh = new T.Mesh(geometry(data.subarray(0, split)), material)
    mesh.customDepthMaterial = depth
    if (!blendedVertices) return { mesh, replaceMaps }

    const net = new T.MeshLambertMaterial({ side: T.DoubleSide, transparent: true, depthWrite: false })
    net.forceSinglePass = true
    if (maps.banners) net.customProgramCacheKey = () => 'track-banners-blended'
    net.onBeforeCompile = (shader, renderer) => {
        bindLayers(shader, renderer)
        shader.fragmentShader = '#define BLENDED_SCENERY\n' + shader.fragmentShader
    }
    const blended = new T.Mesh(geometry(data.subarray(split)), net)
    blended.receiveShadow = true
    return { mesh, replaceMaps, blended }
}

export function addDaylight(group: T.Group, bounds: T.Box3) {
    const sun = new T.DirectionalLight(0xffebce, 2.45)
    const radius = bounds.getBoundingSphere(new T.Sphere()).radius + 35
    bounds.getCenter(sun.target.position)
    sun.position.set(-.62, .83, .55).normalize().multiplyScalar(radius * 1.5).add(sun.target.position)
    sun.castShadow = true
    const shadow = sun.shadow
    shadow.camera = new T.OrthographicCamera(-radius, radius, radius, -radius, 1, radius * 3)
    shadow.mapSize.set(2048, 2048)
    shadow.bias = -.00015
    shadow.normalBias = .09
    shadow.autoUpdate = false
    shadow.needsUpdate = true
    shadow.intensity = .79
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
        uniforms: {
            sunlight: { value: sun.position.clone().sub(sun.target.position).normalize() },
            horizon: { value: new T.Color(0xdbeaf5) }
        },
        fragmentShader: `
            varying vec3 direction;
            uniform vec3 sunlight;
            uniform vec3 horizon;

            float hashCell(vec2 cell) {
                vec3 p = fract(cell.xyx * vec3(.1031, .1030, .0973));
                p += dot(p, p.yzx + 33.33);
                return fract((p.x + p.y) * p.z);
            }

            float noise2d(vec2 p) {
                vec2 cell = floor(p);
                vec2 t = fract(p);
                t = t * t * (3. - 2. * t);
                return mix(mix(hashCell(cell), hashCell(cell + vec2(1., 0.)), t.x),
                           mix(hashCell(cell + vec2(0., 1.)), hashCell(cell + 1.), t.x), t.y);
            }

            float cloudField(vec2 p) {
                float density = 0.;
                float weight = .52;
                for (int i = 0; i < 5; ++i) {
                    density += weight * noise2d(p);
                    p = mat2(1.67, 1.26, -1.26, 1.67) * p;
                    weight *= .5;
                }
                return density;
            }

            void main() {
                vec3 ray = normalize(direction);
                float glow = max(dot(ray, sunlight), 0.);
                vec3 color = mix(horizon, vec3(.08, .30, .64), smoothstep(.0, .68, ray.y));
                color += vec3(1., .86, .66) * (.32 * pow(glow, 12.) + .7 * pow(glow, 280.));
                if (ray.y > .015) {
                    vec2 p = ray.xz * vec2(1.35, 1.95) / (ray.y + .12);
                    float density = cloudField(p);
                    float cover = smoothstep(.48, .66, density) * smoothstep(.015, .20, ray.y);
                    float thickness = smoothstep(.54, .76, density);
                    vec3 cloud = mix(vec3(1., .985, .965), vec3(.57, .665, .78), thickness);
                    color = mix(color, cloud + .24 * pow(glow, 8.), cover);
                }
                gl_FragColor = vec4(color, 1.);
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
    signal: AbortSignal,
    cutawayHeight?: number) {

    const { plain, road, indices, scenery } = await decodeGeometry(data.scene)
    signal.throwIfAborted()
    let maps = await decodeScenery(data.scenery, renderer)
    const textures: T.Texture[] = []
    const mesh = new T.Group()
    let reflections: ReturnType<typeof createFloorReflections> | undefined
    function dispose() {
        reflections?.dispose()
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

    const bounds = new T.Box3()
    const point = new T.Vector3()
    for (let i = 0; i < road.length; i += 8) bounds.expandByPoint(point.fromArray(road, i))
    let surroundings: ReturnType<typeof buildScenery>
    const shadows = createContactShadows()
    try {
        signal.throwIfAborted()
        const multisampled = renderer.getContext().getContextAttributes()?.antialias === true
        surroundings = buildScenery(scenery, maps, data.manifest, multisampled, bounds.getCenter(point).y, shadows)
        mesh.add(surroundings.mesh)
        if (surroundings.blended) mesh.add(surroundings.blended)
        for (const buffer of data.textures) {
            signal.throwIfAborted()
            const image = await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' })
            textures.push(trackTexture(image, textures.length > 0))
        }
        signal.throwIfAborted()
        const lights = data.manifest.ceilingLights
        if (lights) {
            if (plain.length !== lights.segments.length * 20) throw new Error('Не совпадает число рассеивателей')
            reflections = createFloorReflections(lights)
        }
        const ground = buildTrackMesh(plain, textures[3], textures[4], shadows)
        if (lights) ground.material.emissive.setRGB(.88, .92, 1)
        const asphalt = buildAsphalt(road, indices, textures, shadows, reflections)
        ground.castShadow = surroundings.mesh.castShadow = true
        ground.receiveShadow = surroundings.mesh.receiveShadow = asphalt.receiveShadow = true
        mesh.add(ground, asphalt)
    } catch (error) {
        maps.dispose()
        dispose()
        throw error
    }

    const shadow = addDaylight(mesh, bounds)
    const walls = data.walls
    const barriers = new T.BufferGeometry()
    barriers.setAttribute('position', new T.BufferAttribute(walls, 3))
    const fence = new T.Mesh(barriers, new T.MeshBasicMaterial({ side: T.DoubleSide }))
    const caster = new T.Raycaster()
    const hits: T.Intersection[] = []
    const heightAt = surface.heightAt.bind(surface)

    const cutaway = cutawayHeight === undefined ? undefined : {
        height: cutawayHeight,
        planes: [new T.Plane(new T.Vector3(0, -1, 0), cutawayHeight)]
    }

    function limitCamera(eye: T.Vector3, target: T.Vector3) {
        const { origin, direction } = caster.ray
        origin.copy(target)
        origin.y += .56
        if (cutawayHeight !== undefined) {
            eye.lerp(origin, .37)
            eye.y = Math.min(cutawayHeight - .25, origin.y + (eye.y - origin.y) * 1.45)
        }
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
        if (cutawayHeight !== undefined) eye.y = Math.min(eye.y, cutawayHeight - .25)
    }

    return {
        mesh, heightAt, limitCamera, cutaway, walls: surface.walls, quality,
        updateContactShadow: shadows.update,
        replaceScenery(next: SceneryMaps, level: Quality) {
            surroundings.replaceMaps(next)
            maps.dispose()
            maps = next
            shadow.needsUpdate = true
            this.quality = level
        },
        dispose() {
            maps.dispose()
            shadow.dispose()
            barriers.dispose()
            fence.material.dispose()
            dispose()
        }
    }
}

export type TrackScene = Awaited<ReturnType<typeof createTrackScene>>
