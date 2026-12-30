import * as T from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createHubPose, sampleHub } from '../vehicle/kinematics'
import { selectedVehicle, vehicles } from '../vehicle/catalog'
import type { VehicleProfile } from '../vehicle/profile'
import { coupe, hubs, massCenter, mountHeight, steeringLock, wheelAxles } from '../vehicle/coupe'
import type { Run } from '../simulation/recording'
import type { Pose } from './poses'
import type { OpponentPose } from '../multiplayer/types'

import { createShowroom } from './vehicle/showroom'
import { shadowLength, shadowScale, shadowWidth } from './vehicle/dimensions'
import { buildBody, createBodyGroup } from './vehicle/body'
import { buildCabin } from './vehicle/cabin'
import { buildOpenWheel, buildSlick, isOpenWheel } from './vehicle/openWheel'
import { collectTextures, copyWheel, createBodyPaint, createVehicleResources, loadVehicleModel, playerSource, setBrakeLights, type ModelProgress, type RollingModel } from './vehicle/gr86'
import type { Quality } from '../world/tracks/trackPackage'
import { createOpponent } from './vehicle/opponent'
import { createChase } from './chase'
import { createTireSmoke } from './tireSmoke'
import { buildAsphalt } from './world/asphalt'
import { createMarket } from './world/market'
import { heightAt as parkingHeight, storeBox } from '../world/parking/parking'
import type { TrackScene } from './world/trackScene'

type Exterior = Awaited<ReturnType<typeof loadVehicleModel>>
type Models = {
    loading?: AbortController
    exterior?: Exterior
    compact?: RollingModel
    far?: T.Object3D
    loadingCompact?: boolean
    loadingFar?: boolean
    retryAt?: number
}
export type DriveScene = Pick<TrackScene, 'mesh' | 'heightAt' | 'limitCamera' | 'walls' | 'quality' | 'updateContactShadow' | 'dispose'> & Partial<Pick<TrackScene, 'cutaway'>>
type HeightAt = (x: number, z: number) => number
const flatHeight = () => 0

const cyan = 0x58eafa
const green = 0x80ff9a
const road = new T.Plane(new T.Vector3(0,1,0), 0)
const newtonsPerMeter = 4000
function buildWheel(tireProfile: typeof wheelAxles[number]['tire']) {
    if (isOpenWheel()) return buildSlick(tireProfile, road)
    const { radius, width } = tireProfile
    const wheel = new T.Group()
    const tire = new T.Mesh(new T.CylinderGeometry(radius, radius,
        width, 48), new T.MeshStandardMaterial({ color: 0x172331, clippingPlanes: [road] }))
    tire.rotation.z = Math.PI / 2
    wheel.add(tire)
    const rim = new T.MeshStandardMaterial({ color: 0xb7cfe3, metalness: .45 })
    for (const sign of [-1, 1]) {
        const face = new T.Group()
        face.position.x = sign * width / 2
        const ring = new T.Mesh(new T.TorusGeometry(.22, .012, 8, 48), rim)
        ring.rotation.y = Math.PI / 2
        face.add(ring)
        for (let i = 0; i < 5; i++) {
            const spoke = new T.Mesh(new T.BoxGeometry(.015,.435,.026), rim)
            spoke.rotation.x = i * Math.PI / 5
            face.add(spoke)
        }
        wheel.add(face)
    }
    return wheel
}

function marker(radius: number, color: number) {
    const dot = new T.Mesh(new T.SphereGeometry(radius),
        new T.MeshBasicMaterial({ color, depthTest: false, transparent: true, fog: false }))
    dot.renderOrder = 5
    return dot
}

function forceArrow(color: number) {
    const arrow = new T.ArrowHelper(new T.Vector3(0,1,0), undefined, 1, color)
    for (const part of [arrow.line, arrow.cone]) {
        const material = part.material as T.LineBasicMaterial | T.MeshBasicMaterial
        material.depthTest = false
        material.transparent = true
        material.fog = false
        part.renderOrder = 4
    }
    return arrow
}

function sizeArrow(arrow: T.ArrowHelper, force: number) {
    arrow.visible = force > 0
    if (!arrow.visible) return
    const length = force / newtonsPerMeter
    const head = Math.min(.10, length * .4)
    arrow.setLength(length, head, head * .7)
}

function buildGrid() {
    const tile = document.createElement('canvas')
    tile.width = tile.height = 1024
    const ctx = tile.getContext('2d')!
    ctx.fillStyle = '#0e1d30'
    ctx.fillRect(0, 0, tile.width, tile.height)
    ctx.scale(tile.width / 10, tile.height / 10)
    for (let i = 0; i <= 10; i++) {
        const major = i % 5 === 0
        ctx.fillStyle = major ? '#385772' : '#20364e'
        const size = major ? .035 : .016
        ctx.fillRect(i - size / 2, 0, size, 10)
        ctx.fillRect(0, i - size / 2, 10, size)
    }
    ctx.fillStyle = '#75cddb'
    for (const x of [0,10]) {
        for (const y of [0,10]) {
            ctx.fillRect(x - .25, y - .035, .5, .07)
            ctx.fillRect(x - .035, y - .25, .07, .5)
        }
    }
    const map = new T.CanvasTexture(tile)
    map.colorSpace = T.SRGBColorSpace
    map.wrapS = map.wrapT = T.RepeatWrapping
    map.repeat.set(16,16)
    map.anisotropy = 4
    const grid = new T.Mesh(new T.PlaneGeometry(160,160), new T.MeshBasicMaterial({ map }))
    grid.rotation.x = -Math.PI / 2
    return grid
}

function createWheelView([x,y,z]: typeof hubs[number], index: number) {
    const { kinematics, bump, droop, tire } = wheelAxles[index]
    const poseHub = createHubPose()
    const assembly = new T.Group()
    let carrier: T.Object3D = new T.Group()
    let wheel: T.Object3D = buildWheel(tire)
    const stripe = new T.Mesh(new T.BoxGeometry(tire.width + .02, .063, .028),
        new T.MeshBasicMaterial({ color: 0xffb644, clippingPlanes: [road] }))
    stripe.position.y = kinematics ? tire.radius - .04 : .266
    wheel.add(stripe)
    const hub = marker(.045, cyan)
    const ray = new T.Mesh(new T.CylinderGeometry(.007,.007,1,8),
        new T.MeshBasicMaterial({ color: cyan, transparent: true, depthTest: false, fog: false }))
    ray.renderOrder = 3
    carrier.add(wheel, hub)
    assembly.add(carrier, ray)
    assembly.position.set(x, y, z)

    const contact = new T.Group()
    const patch = new T.Mesh(new T.CircleGeometry(.12, 24),
        new T.MeshBasicMaterial({ color: green, depthTest: false, transparent: true,
            opacity: .75, fog: false, side: T.DoubleSide }))
    patch.rotation.x = -Math.PI / 2
    patch.scale.y = .68
    patch.renderOrder = 3
    const normal = forceArrow(green)
    const tangent = forceArrow(0xff799d)
    contact.add(patch, normal, tangent)

    const direction = new T.Vector3()
    const up = new T.Vector3()
    const right = new T.Vector3()
    const basis = new T.Matrix4()
    let detailed = isOpenWheel()
    function replaceWheel(model: Exterior['wheels'][number]) {
        const reference = (index < 2 ? vehicles[0].front : vehicles[0].rear).tire
        if (!playerSource(selectedVehicle)?.eye && (tire.radius !== reference.radius || tire.width !== reference.width)) return
        assembly.remove(carrier)
        const copy = copyWheel(model)
        carrier = copy.carrier
        carrier.position.set(0, 0, 0)
        wheel = copy.wheel
        carrier.add(hub)
        wheel.add(stripe)
        assembly.add(carrier)
        detailed = true
        stripe.visible = hub.visible
    }

    function setDiagnostics(enabled: boolean) {
        hub.visible = ray.visible = enabled
        stripe.visible = !detailed || enabled
        if (!enabled) contact.visible = false
    }

    function update(pose: Pose, state: Pose['wheels'][number], heightAt: HeightAt) {
        if (kinematics) {
            sampleHub(poseHub, kinematics, bump, droop, state.travel, pose.steering, index % 2 === 1)
            assembly.position.set(x + poseHub.offsetX, y, z + poseHub.offsetZ)
        }
        carrier.position.y = state.travel
        carrier.rotation.set(0, state.steer, -state.camber, 'YZX')
        wheel.rotation.x = -state.spin
        if (!hub.visible) return

        const origin = contact.position.set(assembly.position.x, mountHeight, assembly.position.z)
        origin.applyQuaternion(pose.orientation).add(pose.position)
        direction.set(0,-1,0).applyQuaternion(pose.orientation)
        const surface = state.load > 0 ? state.pressureY : heightAt(state.pressureX,state.pressureZ)
        const distance = direction.y < 0 ? (surface-origin.y) / direction.y : Infinity
        const reach = mountHeight - y + droop + tire.radius
        const length = T.MathUtils.clamp(distance, 0, reach)
        ray.scale.y = length
        ray.position.y = mountHeight - y - length / 2

        contact.visible = state.load > 0
        if (!contact.visible) return
        origin.set(state.pressureX, surface, state.pressureZ)
        direction.set(-Math.sin(state.steer), 0, -Math.cos(state.steer))
        up.set(state.normalX,state.normalY,state.normalZ).normalize()
        direction.applyQuaternion(pose.orientation).negate()
        right.crossVectors(up,direction).normalize()
        direction.crossVectors(right,up)
        contact.quaternion.setFromRotationMatrix(basis.makeBasis(right,up,direction))
        sizeArrow(normal, state.load)
        sizeArrow(tangent, Math.hypot(state.fx, state.fy))
        if (tangent.visible) tangent.setDirection(direction.set(-state.fy,0,-state.fx).normalize())
    }
    function copyFallbackWheel() {
        const copy = carrier.clone()
        const rolling = copy.children[carrier.children.indexOf(wheel)]
        copy.remove(copy.children[carrier.children.indexOf(hub)])
        rolling.remove(rolling.children[wheel.children.indexOf(stripe)])
        return { carrier: copy, wheel: rolling }
    }

    return { assembly, contact, update, replaceWheel, setDiagnostics, copyFallbackWheel,
        get hubRotation() { return carrier.quaternion } }
}

function createPlayer() {
    const car = new T.Group()
    const resources = createVehicleResources()
    const bodyGroup = createBodyGroup()
    car.add(bodyGroup)
    const singleSeater = isOpenWheel() ? buildOpenWheel(bodyGroup.matrix) : undefined
    const body = singleSeater?.body ?? buildBody()
    const setPanelPaint = createBodyPaint(body)
    const ghost = new T.Group()
    const ghostBody = createBodyGroup()
    ghostBody.add(body.clone())
    ghost.add(ghostBody)
    const tint = new T.MeshBasicMaterial({
        color: 0x74eaff, transparent: true, depthWrite: false, side: T.DoubleSide
    })
    tint.forceSinglePass = true
    const paint = tint.clone()
    if (!singleSeater) {
        paint.vertexColors = true
        paint.onBeforeCompile = shader => {
            shader.vertexShader = shader.vertexShader.replace('#include <color_vertex>', `
                #include <color_vertex>
                vColor = vec3(.26 + .74 * max(vColor.r, max(vColor.g, vColor.b)));
            `)
        }
    }
    ghost.traverse(part => {
        if (part instanceof T.Mesh) part.material = paint
    })
    for (const [index, [x, , z]] of hubs.entries()) {
        const { radius, width } = wheelAxles[index].tire
        const tire = new T.CylinderGeometry(radius, radius, width, 16).rotateZ(Math.PI / 2)
        const wheel = new T.Mesh(tire, tint)
        wheel.position.set(x, radius, z)
        ghost.add(wheel)
    }
    ghost.visible = false
    const { cabin, rim } = singleSeater ?? buildCabin()
    bodyGroup.add(body, cabin)
    const wheels = hubs.map(createWheelView)
    for (const wheel of wheels) {
        car.add(wheel.assembly)
    }
    const center = marker(.085, 0xffaf44)
    center.position.set(...massCenter)
    car.add(center)

    const objects = [car, ghost, ...wheels.map(wheel => wheel.contact)]
    for (const object of objects) resources.collect(object)
    const source = playerSource(selectedVehicle)
    const localCarModel = source?.eye ? { eye: source.eye, pitch: source.pitch } : null
    return {
        objects, resources, car, bodyGroup, singleSeater, body, setPanelPaint, ghost, ghostBody, tint, paint,
        cabin, rim, wheels, center, localCarModel
    }
}

export function createStand(canvas: HTMLCanvasElement, quality: Quality) {
    const renderer = new T.WebGLRenderer({ canvas, antialias: true })
    const scene = new T.Scene()
    scene.background = new T.Color(0xb6dcfa)
    const parkingFog = new T.Fog(0xdcebf5, 65, 180)
    const trackFog = new T.Fog(0xdbeaf5, 120, 450)
    const sun = new T.DirectionalLight(0xfff3dd, 2.2)
    sun.position.set(-40,65,30)
    const ambient = new T.HemisphereLight(0xdeefff, 0x989393, 1.65)
    scene.add(sun, ambient)
    const grid = buildGrid()
    const axes = new T.AxesHelper(1)
    axes.position.set(1.55, .01, -1.8)
    let player = createPlayer()
    const smoke = createTireSmoke()
    smoke.mesh.renderOrder = 1
    scene.add(grid, axes, ...player.objects, smoke.mesh)
    const lot = new T.Group()
    lot.add(buildAsphalt(), createMarket())
    scene.add(lot)
    const slick = new T.Mesh(new T.PlaneGeometry(160,160), new T.MeshBasicMaterial({
        color: 0x8ccfff, transparent: true, opacity: .34, depthWrite: false
    }))
    slick.rotation.x = -Math.PI / 2
    scene.add(slick)
    let track: DriveScene | undefined
    let heightAt: HeightAt = flatHeight
    const gl = renderer.getContext()
    let firstFrame = false
    let fence: WebGLSync | null = null
    let deadline = 0

    function releaseFence() {
        if (fence && 'deleteSync' in gl) gl.deleteSync(fence)
        fence = null
    }

    function waitingForFirstFrame() {
        if (!fence || !('clientWaitSync' in gl)) return false
        if (performance.now() < deadline && gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) return true
        releaseFence()
        return false
    }

    function setArea(area: 'parking' | 'grid' | DriveScene, surface?: Run['surface']) {
        releaseFence()
        firstFrame = typeof area === 'object' && area !== track
        if (track) scene.remove(track.mesh)
        track = typeof area === 'object' ? area : undefined
        if (track) scene.add(track.mesh)
        renderer.shadowMap.enabled = !!track
        shadow.visible = !track
        sun.visible = ambient.visible = !track
        resize()
        scene.fog = track ? trackFog : parkingFog
        chase.far = scene.fog.far + 20
        chase.updateProjectionMatrix()
        renderer.localClippingEnabled = !track
        slick.visible = !!surface
        slick.position.set(surface === 'split' ? -80 : 0,.002,0)
        lot.visible = area === 'parking'
        grid.visible = area === 'grid'
        heightAt = track?.heightAt ?? (lot.visible ? parkingHeight : flatHeight)
    }

    const shade = document.createElement('canvas')
    shade.width = shade.height = 128
    const c = shade.getContext('2d')!
    const gradient = c.createRadialGradient(64,64,0,64,64,64)
    gradient.addColorStop(0,'#000d')
    gradient.addColorStop(.65,'#000a')
    gradient.addColorStop(1,'#0000')
    c.fillStyle = gradient
    c.fillRect(0,0,128,128)
    const shadow = new T.Mesh(new T.PlaneGeometry(shadowWidth, shadowLength, 8, 20).rotateX(-Math.PI/2),
        new T.MeshBasicMaterial({ map: new T.CanvasTexture(shade), transparent: true, depthWrite: false }))
    scene.add(shadow)
    const showroom = createShowroom(renderer, shadow)
    shadow.scale.set(...shadowScale())
    function setDiagnostics(enabled: boolean) {
        player.center.visible = axes.visible = enabled
        for (const wheel of player.wheels) wheel.setDiagnostics(enabled)
    }

    const follow = createChase(canvas)
    const chase = new T.PerspectiveCamera(53, 1, .05, 200)
    const camera = new T.OrthographicCamera(-1,1,1,-1,.01,80)
    const sideCamera = new T.OrthographicCamera()
    const viewport = new T.Vector4()
    const controls = new OrbitControls(camera, canvas)
    controls.enablePan = false
    controls.maxPolarAngle = Math.PI / 2
    controls.minZoom = .12
    controls.maxZoom = 3
    controls.target.set(0,.56,0)
    let view = 'chase'
    let fixed = false
    let mirrored = false

    let playerModels: Models = {}
    const models = new Map<VehicleProfile, Models>([[selectedVehicle, playerModels]])
    let bodyColor: number | undefined
    const opponents: (ReturnType<typeof createOpponent> | undefined)[] = []
    const opponentColors: (number | undefined)[] = []
    let playerModel: RollingModel | undefined
    let clippedWheelsPrepared = false
    let interior: Awaited<ReturnType<Exterior['loadInterior']>> | undefined

    function setBodyColor(color: number) {
        bodyColor = color
        player.setPanelPaint(color)
        playerModels.exterior?.setPaint(color)
    }

    function needsInterior() {
        return !!playerModels.exterior && !interior
    }

    function showCockpit() {
        const { singleSeater, body, cabin, localCarModel } = player
        const { exterior } = playerModels
        const inside = view === 'driver'
        const schematic = !!singleSeater && !exterior
        cabin.visible = schematic || (inside && !interior && !localCarModel)
        body.visible = schematic || (!inside && !exterior)
        chase.fov = inside ? (interior ? 65 : 72) : 53
        chase.updateProjectionMatrix()

        if (!playerModel) return
        playerModel.body.visible = !cabin.visible
        playerModel.low.cabin.visible = !inside || (!!localCarModel && !interior)
        if (interior) interior.cabin.visible = inside
    }

    async function prepareInterior(cabin: T.Object3D, exterior: Exterior) {
        const programs = renderer.info.programs
        const first = programs?.length ?? 0
        const materials = renderer.compile(cabin, chase, scene)
        const textures = new Set<T.Texture>()
        for (const material of materials) collectTextures(material, textures)

        // Three.js запрашивает журнал шейдера при первом показе. Пока драйвер занят, оставляем внешнюю камеру и опрос ввода.
        const parallel = gl.getExtension('KHR_parallel_shader_compile')
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const pending = programs?.slice(first) ?? []
        if (!parallel && pending.length && 'fenceSync' in gl) {
            // Без KHR первый запрос журнала может ждать всю очередь компиляции в потоке ввода.
            const compiled = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
            if (compiled) {
                try {
                    gl.flush()
                    while (gl.clientWaitSync(compiled, 0, 0) === gl.TIMEOUT_EXPIRED) {
                        await frame()
                        if (playerModels.exterior !== exterior || gl.isContextLost()) return
                    }
                } finally {
                    gl.deleteSync(compiled)
                }
            }
        }
        for (const program of pending) {
            do {
                await frame()
                if (playerModels.exterior !== exterior || gl.isContextLost()) return
            } while (parallel && !gl.getProgramParameter(program.program, parallel.COMPLETION_STATUS_KHR))
            program.getUniforms()
        }
        let deadline = 0
        for (const texture of textures) {
            if (performance.now() >= deadline) {
                await frame()
                if (playerModels.exterior !== exterior || gl.isContextLost()) return
                deadline = performance.now() + 3
            }
            renderer.initTexture(texture)
        }
        await frame()
    }

    async function loadInterior(report: ModelProgress, refresh: boolean) {
        const { exterior } = playerModels
        if (!exterior) throw new Error('Сначала загрузите кузов.')
        const loaded = await exterior.loadInterior(report, refresh)
        if (playerModels.exterior !== exterior) return
        await prepareInterior(loaded.cabin, exterior)
        if (playerModels.exterior !== exterior) return
        interior = loaded
        interior.cabin.visible = false
        player.bodyGroup.remove(player.cabin)
        player.bodyGroup.add(interior.cabin)
        showCockpit()
    }

    function displayExterior(exterior: Exterior) {
        playerModels.exterior = exterior
        showroom.displayCar(exterior.body, exterior.low.cabin, exterior.wheels.map(item => item.hub))
        exterior.setPaint(bodyColor)
        player.bodyGroup.remove(player.body)
        setQuality(quality)
    }

    async function loadExterior(report: ModelProgress, refresh: boolean) {
        if (player.singleSeater && !player.localCarModel) return showFallback()
        const versions = playerModels
        versions.loading = new AbortController()
        const exterior = await loadVehicleModel(renderer, road, report, refresh, selectedVehicle, versions.loading.signal)
        if (versions !== playerModels) return exterior.dispose()
        displayExterior(exterior)
    }

    async function prepareVehicle(profile: VehicleProfile, report: ModelProgress, signal: AbortSignal) {
        signal.throwIfAborted()
        const source = playerSource(profile)
        const reuse = !!playerModels.exterior && source?.directory === playerSource(selectedVehicle)?.directory
        const schematic = profile.presentation?.kind === 'open-wheel' && !source?.eye
        const exterior = reuse || schematic ? undefined : await loadVehicleModel(renderer, road, report, false, profile, signal)
        let pending = true

        function dispose() {
            if (!pending) return
            pending = false
            exterior?.dispose()
        }

        function activate() {
            if (!pending || signal.aborted) return dispose()
            pending = false
            releaseEntryMaterials()
            releaseFence()
            releaseOpponents()
            smoke.reset()
            opponentColors.length = 0
            if (reuse) {
                models.clear()
                models.set(profile, playerModels)
                return
            }

            const next = createPlayer()
            showroom.clearCar()
            scene.remove(...player.objects)
            player.resources.dispose()
            playerModels.loading?.abort()
            playerModels.exterior?.dispose()
            models.clear()
            renderer.renderLists.dispose()

            player = next
            playerModels = {}
            models.set(profile, playerModels)
            playerModel = ghostModel = interior = bodyColor = undefined
            clippedWheelsPrepared = false
            shadow.scale.set(...shadowScale())
            scene.add(...player.objects)
            setDiagnostics(axes.visible)
            if (exterior) displayExterior(exterior)
            else showFallback()
        }

        return { activate, dispose }
    }

    function selectPlayerModel() {
        const model = quality === 'compact' && playerModels.compact ? playerModels.compact : playerModels.exterior
        if (!model || model === playerModel) return
        const { bodyGroup, wheels } = player
        if (playerModel) bodyGroup.remove(playerModel.body, playerModel.low.cabin)
        playerModel = model
        bodyGroup.add(model.body, model.low.cabin)
        for (let i = 0; i < wheels.length; i++) wheels[i].replaceWheel(model.wheels[i])
        showCockpit()
    }

    function setQuality(level: Quality) {
        quality = level
        if (quality === 'compact') void loadCompactModel(selectedVehicle, playerModels)
        selectPlayerModel()
    }

    function showFallback() {
        const wheels = wheelAxles.map(axle => buildWheel(axle.tire))
        for (const wheel of wheels) player.resources.collect(wheel)
        showroom.displayCar(player.body, player.cabin, wheels)
    }

    function setView(next: string, origin = player.car.position) {
        view = next
        fixed = false
        mirrored = false
        follow.reset(view === 'chase')
        showCockpit()
        controls.enabled = view === 'orbit' || view === 'side'
        controls.target.set(0,.56,0)
        if (view === 'plan') camera.position.set(0,12,.0001)
        else if (view === 'side') camera.position.set(-7,1.1,0)
        else {
            camera.position.set(-5,3.6,-4)
            if (view === 'orbit' && lot.visible) {
                const x = origin.x + camera.position.x
                const z = origin.z + camera.position.z
                mirrored = x >= storeBox.minX && x <= storeBox.maxX && z >= storeBox.minZ && z <= storeBox.maxZ
                if (mirrored) camera.position.z *= -1
            }
        }
        camera.zoom = view === 'plan' ? .21 : 1
        camera.updateProjectionMatrix()
        controls.update()
    }
    setView(view)

    function toggleFixedCamera() {
        if (view === 'driver') return
        if (fixed) {
            setView(view)
            return
        }

        if (view !== 'chase') chase.position.copy(camera.position)
        controls.enabled = false
        follow.reset(false)
        fixed = true
    }

    function resetCamera(origin: T.Vector3) {
        if (fixed || mirrored) setView(view, origin)
        else follow.resetMotion()
    }

    function resize() {
        const { clientWidth: width, clientHeight: height } = canvas
        renderer.setPixelRatio(Math.min(devicePixelRatio, track?.quality === 'compact' ? 1 : 2))
        renderer.setSize(width, height, false)
        showroom.invalidate()
        const aspect = width / height
        chase.aspect = aspect
        chase.updateProjectionMatrix()
        const halfHeight = Math.max(2.38, 2.8 / aspect)
        camera.top = halfHeight
        camera.bottom = -halfHeight
        camera.right = halfHeight * aspect
        camera.left = -camera.right
        camera.updateProjectionMatrix()
    }
    resize()
    new ResizeObserver(resize).observe(canvas)

    function renderSideView() {
        renderer.getViewport(viewport)
        const ratio = renderer.getPixelRatio()
        const rows = Math.max(1, Math.round(viewport.w * ratio))
        const lowerRows = Math.ceil(rows / 2)
        const right = camera.right / camera.zoom
        const bottom = camera.bottom / camera.zoom
        const top = bottom * (1 - 2 * lowerRows / rows)

        sideCamera.copy(camera)
        if (track) {
            // За ближней плоскостью нужен ближайший к срезу участок покрытия, иначе его закроют дальние ограждения.
            sideCamera.projectionMatrix.makeOrthographic(-right, right, top, bottom, camera.near, -camera.far)
        } else {
            const angle = controls.getPolarAngle()
            const drop = -bottom * Math.sin(angle)
            const height = camera.position.y - player.car.position.y
            const setback = (drop - height + .3) / Math.cos(angle)
            if (setback <= 0) {
                renderer.render(scene, camera)
                return
            }

            // На парковке под асфальтом лежит сплошной газон, поэтому глубину считаем со стороны асфальта.
            const offset = Math.min(setback, camera.far)
            sideCamera.projectionMatrix.makeOrthographic(-right, right, -bottom, bottom, -offset, camera.far)
            sideCamera.projectionMatrixInverse.copy(sideCamera.projectionMatrix).invert()
            const floor = (height - .1) / Math.sin(angle)
            const overlapRows = Math.ceil(lowerRows * (1 + floor / bottom))
            renderer.render(scene, camera)
            renderer.getScissor(viewport)
            renderer.setScissor(0, 0, canvas.clientWidth, Math.max(0, overlapRows) / ratio)
            renderer.setScissorTest(true)
            try {
                renderer.render(scene, sideCamera)
            } finally {
                renderer.setScissorTest(false)
                renderer.setScissor(viewport)
            }
            return
        }
        sideCamera.projectionMatrixInverse.copy(sideCamera.projectionMatrix).invert()

        renderer.setViewport(0, 0, viewport.z, lowerRows / ratio)
        try {
            renderer.render(scene, sideCamera)
        } finally {
            renderer.setViewport(viewport)
        }

        const background = scene.background
        const autoClear = renderer.autoClear
        renderer.clearDepth()
        scene.background = null
        renderer.autoClear = false
        try {
            renderer.render(scene, camera)
        } finally {
            renderer.autoClear = autoClear
            scene.background = background
        }
    }

    const forward = new T.Vector3()
    const target = new T.Vector3()
    const sight = new T.Line3()
    const nearest = new T.Vector3()

    let ghostModel: RollingModel | undefined
    function displayGhostModel(model: RollingModel) {
        const { ghost, ghostBody, tint } = player
        ghostModel = model
        const shell = model.body.clone()
        const seats = model.low.cabin.clone()
        shell.visible = seats.visible = true
        ghostBody.clear().add(shell, seats)
        ghost.clear().add(ghostBody)
        for (const [index, { hub }] of model.wheels.entries()) {
            const wheel = hub.clone()
            wheel.position.fromArray(hubs[index])
            ghost.add(wheel)
        }
        ghost.traverse(part => {
            if (part instanceof T.Mesh) part.material = tint
        })
    }

    function showGhost(eye: T.Vector3, reference?: Pick<Pose, 'position' | 'orientation'>) {
        const { ghost, car, tint, paint } = player
        ghost.visible = !!reference
        if (reference) {
            const model = playerModels.compact ?? playerModels.exterior
            if (model && model !== ghostModel) {
                displayGhostModel(model)
                void loadCompactModel(selectedVehicle, playerModels)
            }
            ghost.position.copy(reference.position)
            ghost.quaternion.copy(reference.orientation)
            sight.start.copy(eye)
            sight.end.copy(car.position).y += .6
            sight.closestPointToPoint(reference.position, true, nearest)
            const distance = nearest.distanceTo(reference.position)
            paint.opacity = .36 * T.MathUtils.smoothstep(distance, 1.8, 4)
            tint.opacity = paint.opacity * .6
            ghost.visible = paint.opacity > 0
        }
    }

    function updateContactShadow() {
        const { car } = player
        if (track) {
            track.updateContactShadow(car, opponents)
            return
        }

        shadow.position.copy(car.position)
        shadow.position.y += .009
        shadow.rotation.y = Math.atan2(-forward.x,-forward.z)
        const points = shadow.geometry.attributes.position
        for (let i = 0; i < points.count; i++) {
            const x = points.getX(i) * shadow.scale.x, z = points.getZ(i) * shadow.scale.z
            const level = heightAt(car.position.x-x*forward.z-z*forward.x, car.position.z+x*forward.x-z*forward.z)
            points.setY(i, Number.isFinite(level) ? level - car.position.y : -1)
        }
        points.needsUpdate = true
    }

    const placeholder = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color: 0x708092 }))
    placeholder.material.name = 'body'

    function addOpponent(index: number, profile: VehicleProfile) {
        opponents[index]?.dispose()
        const versions = models.get(profile)
        const model = versions?.exterior
        let opponent: ReturnType<typeof createOpponent>
        if (model) {
            opponent = createOpponent(profile, model.body, model.low.cabin, model.wheels.map(copyWheel))
        } else if (profile === selectedVehicle) {
            const { body, singleSeater, wheels } = player
            opponent = createOpponent(profile, body, singleSeater?.cabin, wheels.map(wheel => wheel.copyFallbackWheel()))
        } else {
            const { width, height, length, wheelbase, frontOverhang } = profile.body
            placeholder.scale.set(width, height, length)
            placeholder.position.set(0, height / 2, (length - wheelbase) / 2 - frontOverhang)
            opponent = createOpponent(profile, placeholder, undefined, [])
        }
        if (versions?.compact) opponent.addCompactModel(versions.compact)
        if (versions?.far) opponent.addFarModel(versions.far)
        opponent.setPaint(opponentColors[index])
        scene.add(opponent.car)
        opponents[index] = opponent
        return opponent
    }

    async function loadCompactModel(profile: VehicleProfile, versions: Models) {
        if (!versions.exterior || versions.compact || versions.loadingCompact) return
        versions.loadingCompact = true
        try {
            const compact = await versions.exterior.loadCompact()
            const owner = versions === playerModels ? selectedVehicle : profile
            if (models.get(owner) !== versions) return
            versions.compact = compact
            if (versions === playerModels) selectPlayerModel()
            for (const opponent of opponents) {
                if (opponent?.profile === owner) opponent.addCompactModel(versions.compact)
            }
        } catch (error) {
            if (models.get(profile) === versions) console.warn('Сохранена подробная модель.', error)
        } finally {
            versions.loadingCompact = false
        }
    }

    async function loadFarModel(profile: VehicleProfile, versions: Models) {
        // В дальней модели колёса слиты с кузовом, поэтому при отдельной позе оставляем раздельную геометрию.
        if (profile.body.pose || !versions.exterior || versions.far || versions.loadingFar) return
        versions.loadingFar = true
        try {
            const far = await versions.exterior.loadFar()
            if (models.get(profile) !== versions) return
            versions.far = far
            for (const opponent of opponents) {
                if (opponent?.profile === profile) opponent.addFarModel(versions.far)
            }
        } catch (error) {
            if (models.get(profile) === versions) console.warn('Не удалось загрузить дальнюю модель.', error)
        } finally {
            versions.loadingFar = false
        }
    }

    async function loadOpponentModels(profile: VehicleProfile) {
        const loading = new AbortController()
        const versions: Models = { loading }
        models.set(profile, versions)
        try {
            const exterior = await loadVehicleModel(renderer, road, () => {}, false, profile, loading.signal, true)
            if (models.get(profile) !== versions) return exterior.dispose()
            versions.exterior = exterior
        } catch (error) {
            if (models.get(profile) !== versions) return
            versions.retryAt = performance.now() + 30000
            console.warn('Не удалось загрузить модель ' + profile.name, error)
            return
        }
        opponents.forEach((opponent, index) => {
            if (opponent?.profile === profile) addOpponent(index, profile)
        })
        void loadCompactModel(profile, versions)
        void loadFarModel(profile, versions)
    }

    function releaseUnusedModels() {
        for (const [profile, versions] of models) {
            if (versions === playerModels || opponents.some(opponent => opponent?.profile === profile)) continue
            models.delete(profile)
            versions.loading?.abort()
            versions.exterior?.dispose()
        }
    }

    function releaseOpponents() {
        for (const opponent of opponents) opponent?.dispose()
        opponents.length = 0
        releaseUnusedModels()
    }

    function prepareOpponents(multiplayer = false, protectEntry = false) {
        releaseEntryMaterials()
        releaseOpponents()
        if (!multiplayer && !protectEntry) return

        const sample = addOpponent(0, selectedVehicle)
        void loadCompactModel(selectedVehicle, playerModels)
        void loadFarModel(selectedVehicle, playerModels)
        sample.prepare(renderer, chase, scene)
        prepareEntryFrame = protectEntry
        if (renderer.localClippingEnabled && !clippedWheelsPrepared) {
            sample.prepareClippedWheels(renderer, scene)
            clippedWheelsPrepared = true
            firstFrame = true
        }
    }

    function setOpponentColor(index: number, color?: number) {
        opponentColors[index] = color
        opponents[index]?.setPaint(color)
    }

    function updateOpponents(remotes: (OpponentPose | undefined)[], time: number) {
        let changed = false
        const count = Math.max(remotes.length, opponents.length)
        for (let i = 0; i < count; i++) {
            const remote = remotes[i]
            let opponent = opponents[i]
            if (remote) {
                const profile = opponent?.profile.id === remote.vehicleId ? opponent.profile
                    : vehicles.find(vehicle => vehicle.id === remote.vehicleId)
                if (!profile) {
                    opponent?.update(undefined, time)
                    continue
                }
                const versions = models.get(profile)
                if (!versions || versions.retryAt && performance.now() >= versions.retryAt) void loadOpponentModels(profile)
                if (opponent?.profile !== profile) {
                    opponent = addOpponent(i, profile)
                    changed = true
                }
            } else if (opponent && opponent.profile !== selectedVehicle) {
                opponent.dispose()
                opponents[i] = undefined
                changed = true
                continue
            }
            opponent?.update(remote, time)
        }
        if (changed) releaseUnusedModels()
    }

    const transparentMaterials = new Map<T.Material, T.Material>()
    const originals = new Map<T.Mesh, T.Mesh['material']>()

    function transparentCopy(source: T.Material) {
        let copy = transparentMaterials.get(source)
        if (!copy) {
            copy = source.clone()
            copy.transparent = true
            copy.depthWrite = false
            copy.opacity *= .46
            copy.alphaTest *= .46
            transparentMaterials.set(source, copy)
        }
        return copy
    }

    function showProtectedCar(node: T.Object3D) {
        if (!(node instanceof T.Mesh)) return
        const source = node.material
        originals.set(node, source)
        node.material = Array.isArray(source) ? source.map(transparentCopy) : transparentCopy(source)
    }

    function restoreCarMaterials() {
        for (const [mesh, material] of originals) mesh.material = material
        originals.clear()
    }

    let prepareEntryFrame = false
    let showingProtectedCar = false

    function warmEntryMaterials(camera: T.Camera) {
        // compile не учитывает отсечение в реальном кадре. Прогреваем этот вариант до начала опроса ввода.
        const region = renderer.getScissor(new T.Vector4())
        const enabled = renderer.getScissorTest()
        renderer.setScissor(0, 0, 0, 0)
        renderer.setScissorTest(true)
        try {
            player.car.traverse(showProtectedCar)
            renderer.render(scene, camera)
        } finally {
            restoreCarMaterials()
            renderer.setScissor(region)
            renderer.setScissorTest(enabled)
            prepareEntryFrame = false
        }
    }

    function releaseEntryMaterials() {
        prepareEntryFrame = false
        for (const material of transparentMaterials.values()) material.dispose()
        transparentMaterials.clear()
        showingProtectedCar = false
    }

    let lastOpponentTime = 0
    function draw(pose: Pose,
        stepsAgo: number,
        reference?: Pick<Pose, 'position' | 'orientation'>,
        remotes: (OpponentPose | undefined)[] = [],
        time = 0,
        protectedEntry = false) {

        const { exterior } = playerModels
        const { car, wheels, singleSeater, center, rim, localCarModel, bodyGroup } = player
        updateOpponents(remotes, time)
        car.position.copy(pose.position)
        car.quaternion.copy(pose.orientation)
        grid.position.set(Math.round(car.position.x / 10) * 10, 0, Math.round(car.position.z / 10) * 10)
        let totalTravel = 0
        for (let i = 0; i < wheels.length; i++) {
            wheels[i].update(pose, pose.wheels[i], heightAt)
            if (!exterior) singleSeater?.arms[i](wheels[i].assembly.position, pose.wheels[i].travel, wheels[i].hubRotation)
            totalTravel += pose.wheels[i].travel
        }
        center.position.y = massCenter[1] + totalTravel * coupe.wheelMass / coupe.mass
        forward.set(0,0,-1).applyQuaternion(pose.orientation).setY(0).normalize()
        updateContactShadow()
        target.copy(car.position)
        const inside = view === 'driver'
        const steering = pose.steering * T.MathUtils.degToRad(steeringLock)
        exterior?.setBraking(pose.brake > 0)
        if (singleSeater && !exterior) {
            setBrakeLights(singleSeater.lights, pose.brake > 0)
            singleSeater.setRpm(pose.rpm)
            rim.rotation.z = steering
        } else if (!inside || (localCarModel && !interior)) playerModel?.low.steer(steering)
        else if (interior) {
            interior.steer(steering)
            interior.setRpm?.(pose.rpm)
        } else rim.rotation.z = steering

        let active: T.Camera = chase
        if (fixed) {
            target.y += .56
            chase.lookAt(target)
        } else if (inside) {
            const model = exterior && localCarModel
            if (model) chase.position.fromArray(model.eye)
            else if (singleSeater) chase.position.copy(singleSeater.eyes)
            else if (interior) chase.position.set(-.36, 1.02, .255)
            else chase.position.set(-.36, 1.11, .19)
            chase.position.applyMatrix4(bodyGroup.matrix).applyQuaternion(pose.orientation).add(car.position)
            chase.quaternion.copy(pose.orientation).multiply(bodyGroup.quaternion)
            chase.rotateX(model?.pitch ?? (singleSeater ? -.158 : interior ? -.145 : -.085))
        } else if (view === 'chase') {
            follow.position(chase.position,target,forward,lot.visible,stepsAgo)
            track?.limitCamera(chase.position,car.position)
            if (track?.cutaway) {
                const nearWall = 1 - T.MathUtils.smoothstep(chase.position.distanceTo(car.position), 1.9, 3.65)
                target.lerp(car.position, .65 * nearWall)
            }
            chase.lookAt(target)
        } else {
            target.y += .56
            camera.position.sub(controls.target).add(target)
            controls.target.copy(target)
            active = camera
        }
        const elapsed = Math.max(0, Math.min(.1, time - lastOpponentTime))
        lastOpponentTime = time
        for (let i = 0; i < opponents.length; i++) {
            const opponent = opponents[i]
            if (!opponent) continue
            opponent.selectDetail(active, quality)
            smoke.updateOpponent(i, remotes[i], opponent, active, elapsed)
        }
        showGhost(active.position, reference)
        const cutaway = track?.cutaway
        const previousPlanes = renderer.clippingPlanes
        if (cutaway) {
            // Изменение числа плоскостей при переключении камеры заставляет WebGL пересобирать шейдеры во время заезда.
            const clipRoof = active === camera || fixed && chase.position.y >= cutaway.height
            cutaway.planes[0].constant = clipRoof ? cutaway.height : cutaway.height + chase.far
            renderer.clippingPlanes = cutaway.planes
        }
        if (prepareEntryFrame) warmEntryMaterials(active)
        if (protectedEntry) car.traverse(showProtectedCar)
        else if (showingProtectedCar) releaseEntryMaterials()
        showingProtectedCar = protectedEntry
        if (!fixed && view === 'side') renderSideView()
        else renderer.render(scene, active)
        if (protectedEntry) restoreCarMaterials()
        if (cutaway) renderer.clippingPlanes = previousPlanes
        if (firstFrame) {
            firstFrame = false
            if ('fenceSync' in gl) {
                fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
                deadline = performance.now() + 250
            }
        }
        return { camera: active, inside, fixed }
    }
    return {
        renderer, showroom, prepareVehicle, showFallback, resize, loadExterior, loadInterior, needsInterior, setView, toggleFixedCamera,
        get cameraView() { return fixed ? 'fixed' : view },
        resetCamera, draw, setDiagnostics, setArea, setQuality, setBodyColor, setOpponentColor, prepareOpponents, releaseEntryMaterials,
        waitingForFirstFrame, stepChase: follow.step,
        updateSmoke: smoke.update, resetSmoke: smoke.reset
    }
}
