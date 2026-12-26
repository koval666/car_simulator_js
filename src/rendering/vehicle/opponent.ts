import * as T from 'three'
import { coupe, hubs, sprungCenter } from '../../vehicle/coupe'
import type { OpponentPose } from '../../multiplayer/types'
import { createBodyPaint, setBrakeLights } from './gr86'

export function createOpponent(body: T.Object3D,
    cabin: T.Object3D | undefined,
    wheels: { carrier: T.Object3D, wheel: T.Object3D }[]) {

    const car = new T.Group()
    const detail = new T.Group()
    car.add(detail)
    let distant: T.Object3D | undefined
    const shell = body.clone()
    shell.visible = true
    detail.add(shell)
    if (cabin) {
        const seats = cabin.clone()
        seats.visible = true
        detail.add(seats)
    }
    wheels.forEach(({ carrier }, i) => {
        carrier.position.fromArray(hubs[i])
        detail.add(carrier)
    })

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
    detail.traverse(copyMaterials)

    function addDistantModel(model: T.Object3D) {
        distant = model.clone()
        distant.visible = false
        distant.traverse(copyMaterials)
        car.add(distant)
    }

    function selectDetail(camera: T.Camera) {
        if (!car.visible || !distant) return
        const threshold = distant.visible ? 48 : 55
        distant.visible = camera instanceof T.PerspectiveCamera &&
            camera.position.distanceToSquared(car.position) > threshold ** 2
        detail.visible = !distant.visible
    }

    function setOpacity(alpha: number) {
        if (alpha === opacity) return
        opacity = alpha
        for (const [source, material] of materials) applyOpacity(source, material)
    }

    let lastTime = 0
    let generation: number | undefined
    let spin = 0
    function update(pose: OpponentPose | undefined, time: number) {
        car.visible = !!pose && pose.alpha > 0
        if (!pose || !car.visible) {
            generation = undefined
            return
        }
        car.rotation.set(pose.pitch, pose.yaw, pose.roll, 'YXZ')
        car.position.fromArray(sprungCenter).negate().applyQuaternion(car.quaternion)
        car.position.x += pose.x
        car.position.y += pose.y
        car.position.z += pose.z
        if (generation === pose.generation) spin += (time - lastTime) * pose.speed / coupe.radius
        else spin = 0
        generation = pose.generation
        lastTime = time
        for (let i = 0; i < wheels.length; i++) {
            wheels[i].carrier.rotation.set(0, i < 2 ? pose.steer : 0, 0)
            wheels[i].wheel.rotation.x = -spin
        }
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

    return {
        car, update, prepare, prepareClippedWheels, setPaint: createBodyPaint(shell), addDistantModel, selectDetail,
        get opacity() { return car.visible ? opacity : 0 }
    }
}
