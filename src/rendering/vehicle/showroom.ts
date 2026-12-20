import * as T from 'three'
import { hubs } from '../../vehicle/coupe'
import grid from './starting-grid.jpg'

function reflections(renderer: T.WebGLRenderer, image: HTMLImageElement) {
    const sky = document.createElement('canvas')
    sky.width = 512
    sky.height = 256
    const context = sky.getContext('2d')!
    context.drawImage(image, 0, 0, 256, 256)
    context.translate(512, 0)
    context.scale(-1, 1)
    context.drawImage(image, 0, 0, 256, 256)
    const texture = new T.CanvasTexture(sky)
    texture.colorSpace = T.SRGBColorSpace
    const generator = new T.PMREMGenerator(renderer)
    const result = generator.fromEquirectangular(texture)
    generator.dispose()
    texture.dispose()
    return result.texture
}

export function createShowroom(renderer: T.WebGLRenderer, shadow: T.Mesh) {
    const scene = new T.Scene()
    const camera = new T.PerspectiveCamera(31, 1, .1, 100)
    scene.background = new T.Color(0x485064)
    const floor = new T.Mesh(new T.CircleGeometry(80, 96),
        new T.MeshStandardMaterial({ color: 0x34333b, roughness: .85 }))
    floor.rotation.x = -Math.PI / 2
    const key = new T.DirectionalLight(0xd2dfff, 1.75)
    key.position.set(-3, 5, -4)
    const rim = new T.DirectionalLight(0xffae7b, 3.4)
    rim.position.set(3, 2, 4)
    const turntable = new T.Group()
    const contact = shadow.clone()
    contact.geometry = shadow.geometry.clone()
    contact.position.y = .005
    contact.scale.set(1.16, 1, 1.12)
    turntable.add(contact)
    for (const [x, , z] of hubs) {
        const patch = contact.clone()
        patch.scale.set(.2, 1, .13)
        patch.position.set(x, .006, z)
        turntable.add(patch)
    }
    turntable.visible = false
    scene.add(floor, turntable, key, rim, new T.HemisphereLight(0xfff0ed, 0x72667e, 1.25))
    const orbit = document.getElementById('showroom')!
    let dirty = true

    new T.TextureLoader().load(grid, background => {
        background.colorSpace = T.SRGBColorSpace
        scene.background = background
        floor.visible = false
        scene.environment = reflections(renderer, background.image)
        invalidate()
    })
    const inspection = document.getElementById('garage-view')!
    const rearWheel = new T.Vector3(...hubs[3])
    let homeAngle: number | undefined
    let view = { angle: -.88, zoom: 1, x: 0, y: .64 }
    let motion: { start: number, from: typeof view, to: typeof view } | undefined
    let drag: { id: number, x: number, angle: number } | undefined

    function inspect(part: 'rear' | 'wheel' | 'body') {
        const { angle } = view
        homeAngle ??= angle
        const target = part === 'rear' ? Math.PI - .42 : part === 'wheel' ? 1.78 : -.88
        const rotation = angle + Math.atan2(Math.sin(target - angle), Math.cos(target - angle))
        const wheelX = rearWheel.x * Math.cos(target) + rearWheel.z * Math.sin(target)
        const to = part === 'wheel' ? { angle: rotation, zoom: 2.65, x: wheelX, y: .39 }
            : part === 'rear' ? { angle: rotation, zoom: 1.38, x: .48, y: .57 }
            : { angle: rotation, zoom: 1, x: 0, y: .64 }
        motion = { start: performance.now(), from: view, to }
        invalidate()
    }

    function endInspection() {
        if (homeAngle === undefined) return
        view = { angle: homeAngle, zoom: 1, x: 0, y: .64 }
        homeAngle = motion = drag = undefined
        invalidate()
    }

    function animate() {
        if (!motion) return
        const { start, from, to } = motion
        const t = Math.min(1, (performance.now() - start) / 480)
        const mix = (a: number, b: number) => T.MathUtils.lerp(a, b, t * t * (3 - 2 * t))
        view = { angle: mix(from.angle, to.angle), zoom: mix(from.zoom, to.zoom), x: mix(from.x, to.x), y: mix(from.y, to.y) }
        if (t === 1) motion = undefined
    }

    const resize = new ResizeObserver(invalidate)
    for (const surface of [orbit, inspection]) {
        surface.onpointerdown = event => {
            if (drag) return
            motion = undefined
            surface.setPointerCapture(event.pointerId)
            drag = { id: event.pointerId, x: event.clientX, angle: view.angle }
        }
        surface.onpointermove = event => {
            if (event.pointerId !== drag?.id) return
            view.angle = drag.angle + (event.clientX - drag.x) * 5 / (surface.clientWidth * view.zoom)
            invalidate()
        }
        surface.onlostpointercapture = () => { drag = undefined }
        resize.observe(surface)
    }

    function invalidate() {
        dirty = true
    }

    function displayCar(body: T.Object3D,
        cabin: T.Object3D,
        wheels: T.Object3D[]) {
        const car = new T.Group()
        car.add(body.clone(), cabin.clone())
        wheels.forEach((wheel, i) => {
            const copy = wheel.clone()
            copy.position.set(...hubs[i])
            car.add(copy)
        })
        const copy = (material: T.Material) => {
            const clone = material.clone()
            clone.clippingPlanes = null
            if (clone instanceof T.MeshStandardMaterial) {
                if (clone.name === 'brake_lights') clone.emissiveIntensity = .03
                if (clone.name === 'running_lights') clone.emissiveIntensity = 2
                if (clone.name === 'ext_body' || clone.name === 'ext_glass_windows') {
                    clone.envMap = null
                    clone.envMapIntensity = 1.5
                }
            }
            return clone
        }
        car.traverse(node => {
            if (!(node instanceof T.Mesh)) return
            node.material = Array.isArray(node.material) ? node.material.map(copy) : copy(node.material)
        })
        turntable.add(car)
        turntable.visible = true
        invalidate()
    }

    function draw() {
        if (!dirty && !motion) return
        animate()
        const { clientWidth: w, clientHeight: h } = renderer.domElement
        const inspecting = homeAngle !== undefined
        const box = (inspecting ? inspection : orbit).getBoundingClientRect()
        if (!box.width || !box.height) return
        dirty = false
        const distance = 7.4
        const halfWidth = inspecting ? Math.max(2.75 * w / box.width, 1.15 * w / box.height) / view.zoom
            : Math.max(2.6, Math.min(2.83, 1.58 * w / h), 1.02 * w / box.height)
        camera.fov = 2 * Math.atan(halfWidth * h / (distance * w)) * 180 / Math.PI
        camera.position.set(view.x, .98, -distance)
        camera.lookAt(view.x, view.y, 0)
        const { angle } = view
        turntable.rotation.y = angle
        const center = inspecting ? box.top + box.height * .5 : box.top + box.height * .53 + Math.max(0, box.height - w * .6) * .17
        const offset = inspecting ? (w - box.width) / 2 - box.left : w * .043 * Math.sin(2 * angle)
        camera.setViewOffset(w, h, offset, h / 2 - center, w, h)
        const background = scene.background
        if (background instanceof T.Texture) {
            const aspect = background.image.width / background.image.height
            const frameHeight = box.height * 1.08
            const height = Math.max(w / aspect, frameHeight)
            background.repeat.set(w / (height * aspect), h / height)
            background.offset.set((1 - background.repeat.x) / 2, (.5 * (height + frameHeight) - h + box.top) / height)
        }
        renderer.render(scene, camera)
    }

    return { displayCar, invalidate, draw, inspect, endInspection }
}
