import * as T from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { createPanelPaint } from './body'
import { paints } from '../../profile'
import { selectedVehicle, vehicles } from '../../vehicle/catalog'
import type { VehicleProfile } from '../../vehicle/profile'

type ModelSource = { directory: string, eye?: [number, number, number], pitch?: number }
declare const __CAR_MODELS__: Record<string, ModelSource>
declare const __LOCAL_CAR_MODEL__: ModelSource | null

const sources: Record<string, ModelSource> = typeof __CAR_MODELS__ === 'undefined' ? {} : __CAR_MODELS__
const override = typeof __LOCAL_CAR_MODEL__ === 'undefined' ? null : __LOCAL_CAR_MODEL__

export function playerSource(profile: VehicleProfile) {
    return override ?? sources[profile.id] ?? sources[vehicles[0].id]
}

export function collectTextures(material: T.Material, textures: Set<T.Texture>) {
    for (const value of Object.values(material)) {
        if (value instanceof T.Texture && !value.isRenderTargetTexture) textures.add(value)
    }
}

export function createVehicleResources() {
    const geometries = new Set<T.BufferGeometry>()
    const materials = new Set<T.Material>()
    const textures = new Set<T.Texture>()

    function collect(root: T.Object3D) {
        root.traverse(node => {
            if (!(node instanceof T.Mesh || node instanceof T.Line)) return
            geometries.add(node.geometry)
            for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
                if (materials.has(material)) continue
                materials.add(material)
                collectTextures(material, textures)
            }
        })
    }

    function dispose() {
        for (const geometry of geometries) geometry.dispose()
        for (const material of materials) material.dispose()
        for (const texture of textures) {
            texture.dispose()
            texture.image?.close?.()
        }
        geometries.clear()
        materials.clear()
        textures.clear()
    }

    return { collect, dispose }
}

class ModelError extends Error {
    constructor(message: string, readonly retryable = false) {
        super(message)
    }
}

export type ModelProgress = (received: number, total: number, retry: boolean) => void

export function modelFailureReason(error: unknown) {
    if (error instanceof ModelError) return error.message
    return error instanceof TypeError ? 'Проверьте подключение к сети.' : 'Не удалось прочитать модель.'
}

function readGlbSize(header: Uint8Array, offset: number, chunk: Uint8Array) {
    const remaining = header.byteLength - offset
    header.set(chunk.subarray(0, remaining), offset)
    if (chunk.byteLength < remaining) return 0

    const glb = new DataView(header.buffer)
    if (glb.getUint32(0, true) !== 0x46546c67 || glb.getUint32(4, true) !== 2) return 0
    return glb.getUint32(8, true)
}

async function download(url: string, report: ModelProgress, retry: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort)
    const idleTimeoutMs = 60_000
    let timeout = window.setTimeout(abort, idleTimeoutMs)
    try {
        const cache = retry ? 'reload' : import.meta.env.PROD ? 'force-cache' : 'default'
        const response = await fetch(url, { cache, signal: controller.signal })
        if (!response.ok) {
            const status = response.status
            throw new ModelError(`Ошибка HTTP ${status}.`, status >= 500 || status === 408 || status === 429)
        }
        if (!response.body) throw new ModelError('Пустой ответ сервера.', true)

        let total = response.headers.has('Content-Encoding') ? 0 : Number(response.headers.get('Content-Length'))
        const header = new Uint8Array(12)
        let received = 0
        const stream = response.body.pipeThrough(new TransformStream({
            transform(chunk, output) {
                clearTimeout(timeout)
                timeout = window.setTimeout(abort, idleTimeoutMs)
                if (!total && received < header.byteLength) total = readGlbSize(header, received, chunk)
                received += chunk.byteLength
                report(received, total, retry)
                output.enqueue(chunk)
            }
        }))
        return await new Response(stream).arrayBuffer()
    } catch (error) {
        signal?.throwIfAborted()
        if (controller.signal.aborted) throw new ModelError(`Нет данных от сервера ${idleTimeoutMs / 1000} секунд.`, true)
        throw error
    } finally {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timeout)
    }
}

let interiorLoads = 0

async function parseInterior(loader: GLTFLoader, data: ArrayBuffer) {
    // Создание Blob URL сразу для всех изображений GLB задерживает кадр и опустошает очередь звука.
    loader.register(parser => {
        let batch = Promise.resolve()
        let count = 0
        return {
            name: 'InteriorTextures',
            loadTexture(index) {
                if (count++ % 8 === 0) {
                    batch = batch.then(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
                }
                return batch.then(() => parser.loadTexture(index))
            }
        }
    })

    if (!interiorLoads) MeshoptDecoder.useWorkers(1)
    interiorLoads++
    try {
        return await loader.parseAsync(data, '')
    } finally {
        interiorLoads--
        if (!interiorLoads) MeshoptDecoder.useWorkers(0)
    }
}

async function loadPart(directory: string,
    file: string,
    report: ModelProgress,
    refresh: boolean,
    signal?: AbortSignal) {
    const url = `${import.meta.env.BASE_URL}${directory}${file}.glb`
    let retry = refresh
    while (true) {
        report(0, 0, retry)
        try {
            const data = await download(url, report, retry, signal)
            report(data.byteLength, data.byteLength, retry)
            const manager = new T.LoadingManager()
            let textureFailed = false
            manager.onError = () => { textureFailed = true }
            const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder)
            const { scene } = file === 'interior' ? await parseInterior(loader, data) : await loader.parseAsync(data, '')
            if (textureFailed || signal?.aborted) {
                const resources = createVehicleResources()
                resources.collect(scene)
                resources.dispose()
                signal?.throwIfAborted()
                throw new ModelError('Не удалось прочитать текстуру.', true)
            }
            return scene
        } catch (error) {
            signal?.throwIfAborted()
            if (retry || error instanceof ModelError && !error.retryable) throw error
            retry = true
            await new Promise(resolve => setTimeout(resolve, 600))
        }
    }
}

function requireNode(parent: T.Object3D, name: string) {
    const node = parent.getObjectByName(name)
    if (!node || !node.children.length && !(node instanceof T.Mesh)) {
        throw new ModelError(`Нет узла ${name}.`)
    }
    return node
}

function cockpit(root: T.Object3D, detail: 'LR' | 'HR') {
    const cabin = requireNode(root, `COCKPIT_${detail}`)
    const rim = requireNode(cabin, `STEER_${detail}`)
    const straight = rim.quaternion.clone()
    function steer(angle: number) {
        rim.quaternion.copy(straight)
        rim.rotateZ(angle)
    }
    return { cabin, steer }
}

function createRpmDisplay() {
    const canvas = document.createElement('canvas')
    canvas.width = 176
    canvas.height = 72
    const context = canvas.getContext('2d')!
    context.font = 'bold 72px Arial'
    context.textAlign = 'center'
    context.fillStyle = '#ffffff'
    context.strokeStyle = '#10151a'
    context.lineWidth = 9
    context.lineJoin = 'round'
    const texture = new T.CanvasTexture(canvas)
    texture.colorSpace = T.SRGBColorSpace
    const display = new T.Mesh(new T.PlaneGeometry(.048, .0215),
        new T.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }))
    display.position.set(-.354, .815, -.4778)
    display.rotation.x = -.20944

    let shown = -1
    function update(rpm: number) {
        const value = T.MathUtils.clamp(Math.round(rpm), 0, 9999)
        if (shown === value) return
        shown = value
        const digits = String(value)
        context.clearRect(0, 0, canvas.width, canvas.height)
        context.strokeText(digits, 88, 61)
        context.fillText(digits, 88, 61)
        texture.needsUpdate = true
    }

    return { display, update }
}

function createTachometer(cabin: T.Object3D) {
    const scale = requireNode(cabin, 'TACHOMETER')
    const steps: { rpm: number, count: number }[] = scale.userData.rpmSteps
    if (!(scale instanceof T.Mesh) || !Array.isArray(steps) || !steps.length) {
        throw new ModelError('Нет шкалы тахометра GR86.')
    }
    const digits = createRpmDisplay()
    cabin.add(digits.display)

    return (rpm: number) => {
        let count = 0
        for (const step of steps) {
            if (step.rpm > rpm) break
            count = step.count
        }
        scale.geometry.setDrawRange(0, count)
        digits.update(rpm)
    }
}

const environments = new WeakMap<T.WebGLRenderer, T.WebGLRenderTarget>()

function reflectionsFor(renderer: T.WebGLRenderer) {
    const existing = environments.get(renderer)
    if (existing) return existing.texture
    const room = new RoomEnvironment()
    const generator = new T.PMREMGenerator(renderer)
    const reflections = generator.fromScene(room, .04, .1, 100, { size: 128 })
    generator.dispose()
    room.dispose()
    environments.set(renderer, reflections)
    return reflections.texture
}

function forEachMaterial(root: T.Object3D, configure: (material: T.Material) => void) {
    root.traverse(node => {
        if (!(node instanceof T.Mesh)) return
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
            configure(material)
        }
    })
}

function configureMaterials(root: T.Object3D, reflections: T.Texture) {
    const brakeLights = new Set<T.MeshStandardMaterial>()
    forEachMaterial(root, material => {
        if (material.transparent) material.depthWrite = false
        if (!(material instanceof T.MeshStandardMaterial)) return
        material.envMap = reflections
        material.envMapIntensity = .55
        // На расстоянии шаг буфера глубины превышает зазор между наклейкой и её основанием.
        if (material.name === 'ext_plate' || material.name === 'Stickers' || material.name === 'Volant_stickers') {
            material.polygonOffset = true
            material.polygonOffsetFactor = -1
            material.polygonOffsetUnits = -2
        }
        if (material.name === 'brake_lights') brakeLights.add(material)
    })
    return brakeLights
}

export function setBrakeLights(lights: Set<T.MeshStandardMaterial>, braking: boolean) {
    for (const light of lights) light.emissiveIntensity = braking ? 3 : .03
}

type LiveryMask = { red: boolean, gain: number, logos?: T.Vector4[] }

// У обоих бортов своя развёртка. Разбиваем область надписи, чтобы не захватить соседние полосы.
function logoArea(left: number, top: number, right: number, bottom: number) {
    return new T.Vector4(left, top, right, bottom).divideScalar(2048)
}

const liveryMasks = new Map<string, LiveryMask>([
    ['Stickers', { red: false, gain: 1 }],
    ['BODYL', { red: false, gain: 19, logos: [
        logoArea(737, 537, 1096, 619),
        logoArea(1012, 615, 1096, 626),
        logoArea(718, 1582, 766, 1650),
        logoArea(727, 1574, 766, 1583),
        logoArea(754, 1548, 820, 1659),
        logoArea(809, 1546, 1005, 1643),
        logoArea(958, 1528, 1193, 1596)
    ] }],
    ['carpaint', { red: false, gain: 19, logos: [
        logoArea(636, 438, 908, 532),
        logoArea(900, 438, 1113, 551),
        logoArea(612, 1555, 663, 1630),
        logoArea(648, 1527, 885, 1636),
        logoArea(878, 1504, 1082, 1583)
    ] }],
    ['skin', { red: true, gain: 8 }],
    ['carpaint_skin', { red: true, gain: 5 }]
])

function createLiveryPaint(material: T.MeshStandardMaterial, mask: LiveryMask) {
    const paint = new T.Color(-1, -1, -1)
    const kart = material.name === 'Stickers'
    material.customProgramCacheKey = () => 'livery-' + (mask.logos?.length ?? 0)
    material.onBeforeCompile = shader => {
        shader.uniforms.liveryPaint = { value: paint }
        shader.uniforms.redLivery = { value: mask.red }
        shader.uniforms.liveryGain = { value: mask.gain }
        if (mask.logos) {
            shader.defines = { ...shader.defines, LOGO_COUNT: mask.logos.length }
            shader.uniforms.logoAreas = { value: mask.logos }
        }
        // Полосы и надписи запечены в одну текстуру без отдельной маски.
        shader.fragmentShader = `
            uniform vec3 liveryPaint;
            uniform bool redLivery;
            uniform float liveryGain;
            #ifdef LOGO_COUNT
                uniform vec4 logoAreas[LOGO_COUNT];
            #endif
        ` + shader.fragmentShader.replace('#include <map_fragment>', `
            #include <map_fragment>
            if (liveryPaint.r >= 0.0) {
                vec3 sticker = redLivery ? diffuseColor.bgr : diffuseColor.rgb;
                float mask = smoothstep(0.01, 0.08, (sticker.b - max(sticker.r, sticker.g)) * liveryGain);
                #if defined(LOGO_COUNT) && defined(USE_MAP)
                    vec2 uv = fract(vMapUv);
                    for (int i = 0; i < LOGO_COUNT; i++) {
                        vec4 area = logoAreas[i];
                        if (all(greaterThanEqual(uv, area.xy)) && all(lessThanEqual(uv, area.zw))) mask = 0.0;
                    }
                #endif
                float base = min(sticker.r, sticker.g);
                vec3 painted = vec3(base) + liveryPaint * min(1.0, (sticker.b - base) * liveryGain);
                diffuseColor.rgb = mix(diffuseColor.rgb, painted, mask);
            }
        `)
    }
    return (color?: number) => {
        if (color === undefined || (kart && color === paints.neptune.hex)) paint.setRGB(-1, -1, -1)
        else paint.setHex(color)
    }
}

export function createBodyPaint(body: T.Object3D) {
    const painters = new Map<T.MeshStandardMaterial, (color?: number) => void>()
    forEachMaterial(body, material => {
        if (!(material instanceof T.MeshStandardMaterial) || painters.has(material)) return
        const mask = liveryMasks.get(material.name)
        if (mask) painters.set(material, createLiveryPaint(material, mask))
        else if (material.name === 'panels') painters.set(material, createPanelPaint(material))
        else if (['ext_body', 'ext_door_handle_divet', 'body', 'RT_Skin', 'carbody'].includes(material.name)) {
            const original = material.color.clone()
            painters.set(material, color => material.color.set(color ?? original))
        }
    })
    return (color?: number) => {
        for (const paint of painters.values()) paint(color)
    }
}

function rollingModel(root: T.Object3D) {
    const body = requireNode(root, 'BODY')
    const low = cockpit(root, 'LR')
    const wheels = ['LF', 'RF', 'LR', 'RR'].map(side => {
        const hub = requireNode(root, `HUB_${side}`)
        const wheel = requireNode(hub, `WHEEL_${side}`)
        return { hub, wheel }
    })
    return { body, low, wheels }
}

export type RollingModel = ReturnType<typeof rollingModel>

export function copyWheel({ hub, wheel }: RollingModel['wheels'][number]) {
    const carrier = hub.clone()
    return { carrier, wheel: carrier.children[hub.children.indexOf(wheel)] }
}

export async function loadVehicleModel(renderer: T.WebGLRenderer,
    road: T.Plane,
    report: ModelProgress,
    refresh: boolean,
    profile = selectedVehicle,
    signal?: AbortSignal,
    opponent = false) {

    const source = opponent ? sources[profile.id] : playerSource(profile)
    if (!source) throw new ModelError('Нет графики для ' + profile.name)
    const exterior = await loadPart(source.directory, 'exterior', report, refresh, signal)
    const resources = createVehicleResources()
    resources.collect(exterior)
    try {
        signal?.throwIfAborted()
        return configureVehicle(exterior, source, renderer, road, resources)
    } catch (error) {
        resources.dispose()
        throw error
    }
}

function configureVehicle(exterior: T.Object3D,
    source: ModelSource,
    renderer: T.WebGLRenderer,
    road: T.Plane,
    resources: ReturnType<typeof createVehicleResources>) {
    const controller = new AbortController()
    const { signal } = controller
    function dispose() {
        controller.abort()
        resources.dispose()
    }

    async function loadAdditional(file: string, report: ModelProgress, refresh: boolean) {
        const root = await loadPart(source.directory, file, report, refresh, signal)
        resources.collect(root)
        if (signal.aborted) {
            resources.dispose()
            signal.throwIfAborted()
        }
        return root
    }

    const { body, low, wheels } = rollingModel(exterior)
    for (const { wheel } of wheels) {
        forEachMaterial(wheel, material => { material.clippingPlanes = [road] })
    }

    const reflections = reflectionsFor(renderer)
    const brakeLights = configureMaterials(exterior, reflections)
    if (!source.eye && !brakeLights.size) throw new ModelError('В модели отсутствуют стоп-сигналы.')

    const materials = new Map<string, T.Material>()
    forEachMaterial(exterior, material => materials.set(material.name, material))
    async function loadLevel(file: 'distant' | 'far') {
        const model = await loadAdditional(file, () => {}, false)
        model.traverse(node => {
            if (!(node instanceof T.Mesh)) return
            const material = materials.get(node.material.name)
            if (!material) throw new ModelError('Нет материала кузова: ' + node.material.name)
            node.material = material
        })
        return model
    }

    async function loadCompact() {
        return rollingModel(await loadLevel('distant'))
    }

    async function loadFar() {
        return requireNode(await loadLevel('far'), 'BODY')
    }

    async function loadInterior(report: ModelProgress, refresh: boolean) {
        const interior = await loadAdditional('interior', report, refresh)
        const high = cockpit(interior, 'HR')
        configureMaterials(interior, reflections)
        const setRpm = source.eye ? undefined : createTachometer(high.cabin)
        resources.collect(high.cabin)
        return { ...high, setRpm }
    }

    function setBraking(braking: boolean) {
        setBrakeLights(brakeLights, braking)
    }

    return { body, low, wheels, dispose, setBraking, setPaint: createBodyPaint(body), loadInterior, loadCompact, loadFar }
}
