import * as T from 'three'
import { shadowScale as bodyShadowScale } from './dimensions'
import { bodyGeometry } from '../../vehicle/bodyGeometry'
import { createHubPose, sampleHub } from '../../vehicle/kinematics'
import type { VehicleProfile } from '../../vehicle/profile'
import { createBodyGroup } from './body'
import type { OpponentPose } from '../../multiplayer/types'
import { copyWheel, createBodyPaint, setBrakeLights, type RollingModel } from './gr86'
import type { Quality } from '../../world/tracks/trackPackage'

type Wheels = ReturnType<typeof copyWheel>[]

function rollingGroup(profile: VehicleProfile,
    body: T.Object3D,
    cabin: T.Object3D | undefined,
    wheels: Wheels) {

    const { hubs } = bodyGeometry(profile)
    const group = new T.Group()
    const bodyGroup = createBodyGroup(profile.body)
    group.add(bodyGroup)
    const shell = body.clone()
    shell.visible = true
    bodyGroup.add(shell)
    const seats = cabin?.clone()
    if (seats) {
        seats.visible = true
        bodyGroup.add(seats)
    }
    wheels.forEach(({ carrier }, i) => {
        carrier.position.fromArray(hubs[i])
        group.add(carrier)
    })
    return { group, shell, wheels }
}

export function createOpponent(profile: VehicleProfile,
    body: T.Object3D,
    cabin: T.Object3D | undefined,
    wheels: Wheels) {

    const { hubs, sprungCenter } = bodyGeometry(profile)
    const restCamber = hubs.map((_, i) => {
        const { kinematics, bump, droop } = i < 2 ? profile.front : profile.rear
        if (!kinematics?.camberOffset) return 0

        const hub = createHubPose()
        sampleHub(hub, kinematics, bump, droop, 0, 0, i % 2 === 1)
        return hub.camber
    })

    const shadowScale = new T.Vector3(...bodyShadowScale(profile.body))
    const car = new T.Group()
    const detail = rollingGroup(profile, body, cabin, wheels)
    car.add(detail.group)
    let compact: ReturnType<typeof rollingGroup> | undefined
    let far: T.Object3D | undefined

    const materials = new Map<T.Material, T.Material>()
    const lights = new Set<T.MeshStandardMaterial>()
    let opacity = 1
    function applyOpacity(source: T.Material, material: T.Material) {
        const transparent = source.transparent || opacity < 1
        if (material.transparent !== transparent) {
            material.transparent = transparent
            material.depthWrite = opacity === 1 && source.depthWrite
            material.needsUpdate = true
        }
        material.opacity = source.opacity * opacity
    }

    function copy(source: T.Material) {
        const existing = materials.get(source)
        if (existing) return existing
        const material = source.clone()
        applyOpacity(source, material)
        if (material instanceof T.MeshStandardMaterial && material.name === 'brake_lights') lights.add(material)
        materials.set(source, material)
        return material
    }
    function copyMaterials(node: T.Object3D) {
        if (node instanceof T.Mesh) node.material = Array.isArray(node.material) ? node.material.map(copy) : copy(node.material)
    }
    car.traverse(copyMaterials)

    function addCompactModel(model: RollingModel) {
        compact = rollingGroup(profile, model.body, model.low.cabin, model.wheels.map(copyWheel))
        compact.group.traverse(copyMaterials)
    }

    function addFarModel(model: T.Object3D) {
        far = model.clone()
        far.traverse(copyMaterials)
    }

    let active: T.Object3D = detail.group
    let band = 0
    function selectDetail(camera: T.Camera, quality: Quality) {
        if (!car.visible) return
        const distance = camera instanceof T.PerspectiveCamera ? camera.position.distanceToSquared(car.position) : 0
        if (distance > (band === 2 ? 110 : 125) ** 2) band = 2
        else if (distance > (band === 0 ? 55 : 48) ** 2) band = 1
        else band = 0

        const level = quality === 'compact' ? band + 1 : band
        const model = compact && level >= 1 ? compact : detail
        const next = far && level >= 2 ? far : model.group
        if (next !== active) {
            car.remove(active)
            car.add(next)
            active = next
        }
        if (active === far) return
        const rolling = model.wheels
        for (let i = 0; i < rolling.length; i++) {
            rolling[i].carrier.rotation.set(0, i < 2 ? steer : 0, -restCamber[i], 'YZX')
            rolling[i].wheel.rotation.x = -spin[i]
        }
    }

    function setOpacity(alpha: number) {
        if (alpha === opacity) return
        opacity = alpha
        for (const [source, material] of materials) applyOpacity(source, material)
    }

    let lastTime = 0
    let generation: number | undefined
    const spin = new Float64Array(4)
    let steer = 0
    function update(pose: OpponentPose | undefined, time: number) {
        car.visible = !!pose && pose.alpha > 0
        if (!pose || !car.visible) {
            generation = undefined
            band = 0
            return
        }
        car.rotation.set(pose.pitch, pose.yaw, pose.roll, 'YXZ')
        car.position.fromArray(sprungCenter).negate().applyQuaternion(car.quaternion)
        car.position.x += pose.x
        car.position.y += pose.y
        car.position.z += pose.z
        if (generation === pose.generation) {
            for (let i = 0; i < spin.length; i++) {
                const axle = i < 2 ? profile.front : profile.rear
                spin[i] += (time - lastTime) * (pose.wheels?.[i].omega ?? pose.speed / axle.tire.radius)
            }
        } else spin.fill(0)
        generation = pose.generation
        lastTime = time
        steer = pose.steer
        setBrakeLights(lights, pose.brake)
        setOpacity(pose.alpha)
    }

    function prepare(renderer: T.WebGLRenderer, camera: T.Camera, scene: T.Scene) {
        const programs = renderer.info.programs
        const firstNew = programs?.length ?? 0
        setOpacity(.5)
        renderer.compile(car, camera, scene)
        setOpacity(1)
        renderer.compile(car, camera, scene)
        car.visible = false

        // Three.js откладывает проверку шейдеров до первого кадра, что может остановить опрос управления.
        if (!programs) return
        for (let i = firstNew; i < programs.length; i++) programs[i].getUniforms()
    }

    function prepareClippedWheels(renderer: T.WebGLRenderer, scene: T.Scene) {
        // compile пропускает локальные плоскости отсечения. Для этих программ нужен проход render без вывода на экран.
        const sample = new T.Scene()
        sample.fog = scene.fog
        for (const node of scene.children) {
            if (node instanceof T.Light && node.visible) sample.add(node.clone())
        }
        for (const { carrier } of wheels) sample.add(carrier.clone())
        const camera = new T.PerspectiveCamera(60, 1, .1, 20)
        camera.position.z = 8
        const region = renderer.getScissor(new T.Vector4())
        const enabled = renderer.getScissorTest()
        renderer.setScissor(0, 0, 0, 0)
        renderer.setScissorTest(true)
        try {
            setOpacity(.5)
            renderer.render(sample, camera)
            setOpacity(1)
            renderer.render(sample, camera)
        } finally {
            renderer.setScissor(region)
            renderer.setScissorTest(enabled)
        }
    }

    function dispose() {
        car.removeFromParent()
        for (const material of materials.values()) material.dispose()
    }

    return {
        car, profile, hubs, shadowScale, update, prepare, prepareClippedWheels, dispose, setPaint: createBodyPaint(detail.shell),
        addCompactModel, addFarModel, selectDetail,
        get opacity() { return car.visible ? opacity : 0 }
    }
}
