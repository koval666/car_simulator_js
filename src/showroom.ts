import * as T from 'three'
import { hubs } from './coupe'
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
    let angle = -.88
    let dirty = true

    new T.TextureLoader().load(grid, background => {
        background.colorSpace = T.SRGBColorSpace
        scene.background = background
        floor.visible = false
        scene.environment = reflections(renderer, background.image)
        invalidate()
    })
    let drag: { id: number, x: number, angle: number } | undefined
    orbit.onpointerdown = event => {
        if (drag) return
        orbit.setPointerCapture(event.pointerId)
        drag = { id: event.pointerId, x: event.clientX, angle }
    }
    orbit.onpointermove = event => {
        if (event.pointerId !== drag?.id) return
        angle = drag.angle + (event.clientX - drag.x) * 5 / orbit.clientWidth
        invalidate()
    }
    orbit.onlostpointercapture = () => { drag = undefined }
    new ResizeObserver(invalidate).observe(orbit)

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
        if (!dirty) return
        const { clientWidth: w, clientHeight: h } = renderer.domElement
        const box = orbit.getBoundingClientRect()
        if (!box.width || !box.height) return
        dirty = false
        const distance = 7.4
        const halfWidth = Math.max(2.6, Math.min(2.83, 1.58 * w / h), 1.02 * w / box.height)
        camera.fov = 2 * Math.atan(halfWidth * h / (distance * w)) * 180 / Math.PI
        camera.position.set(0, .98, -distance)
        camera.lookAt(0, .64, 0)
        turntable.rotation.y = angle
        const center = box.top + box.height * .53 + Math.max(0, box.height - w * .6) * .17
        camera.setViewOffset(w, h, w * .043 * Math.sin(2 * angle), h / 2 - center, w, h)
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

    return { displayCar, invalidate, draw }
}
