import * as T from 'three'
import { hubs } from './coupe'

export function createShowroom(renderer: T.WebGLRenderer, shadow: T.Mesh) {
    const scene = new T.Scene()
    const camera = new T.PerspectiveCamera(31, 1, .1, 100)
    scene.background = new T.Color(0x7894aa)
    scene.fog = new T.FogExp2(0x7894aa, .026)
    const floor = new T.Mesh(new T.CircleGeometry(80, 96),
        new T.MeshStandardMaterial({ color: 0x36495a, roughness: .75 }))
    floor.rotation.x = -Math.PI / 2
    const key = new T.DirectionalLight(0xfff3df, 2.6)
    key.position.set(-4, 6, -4)
    const rim = new T.DirectionalLight(0xc6ebff, 3)
    rim.position.set(3, 2, 4)
    const contact = shadow.clone()
    contact.geometry = shadow.geometry.clone()
    contact.position.y = .005
    scene.add(floor, contact, key, rim, new T.HemisphereLight(0xf5faff, 0x8298b5, 1.65))
    const orbit = document.getElementById('showroom')!
    let angle = -.84
    let dirty = true
    let drag: { id: number, x: number, angle: number } | undefined
    orbit.onpointerdown = event => {
        if (drag) return
        orbit.setPointerCapture(event.pointerId)
        drag = { id: event.pointerId, x: event.clientX, angle }
    }
    orbit.onpointermove = event => {
        if (event.pointerId !== drag?.id) return
        angle = drag.angle + (event.clientX - drag.x) * 5 / orbit.clientWidth
        dirty = true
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
            if (clone instanceof T.MeshStandardMaterial && clone.name === 'brake_lights') clone.emissiveIntensity = .03
            return clone
        }
        car.traverse(node => {
            if (!(node instanceof T.Mesh)) return
            node.material = Array.isArray(node.material) ? node.material.map(copy) : copy(node.material)
        })
        scene.add(car)
        invalidate()
    }

    function draw() {
        if (!dirty) return
        const { clientWidth: w, clientHeight: h } = renderer.domElement
        const box = orbit.getBoundingClientRect()
        if (!box.width || !box.height) return
        dirty = false
        const distance = 6.8
        camera.fov = 2 * Math.atan(Math.max(1.46 * box.width / box.height, 2.7) * h / (distance * box.width)) * 180 / Math.PI
        camera.position.set(Math.sin(angle) * distance, .64 + distance * .19, -Math.cos(angle) * distance)
        camera.lookAt(0, .64, 0)
        camera.setViewOffset(w, h, (w - box.width) / 2 - box.left, (h - box.height) / 2 - box.top, w, h)
        renderer.render(scene, camera)
    }

    return { displayCar, invalidate, draw }
}
