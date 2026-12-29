import * as T from 'three'
import { paintHex, type PaintId } from '../../profile'
import { createBodyGroup } from './body'
import { createBodyPaint } from './gr86'
import { hubs } from '../../vehicle/coupe'
import { shadowScale, vehicleScale } from './dimensions'
import { setupPaddockLighting } from './studio'

export function createShowroom(renderer: T.WebGLRenderer, shadow: T.Mesh) {
    let { span, height, tire } = vehicleScale()
    let centerHeight = .64 * height
    const scene = new T.Scene()
    const camera = new T.PerspectiveCamera(31, 1, .1, 100)
    const illuminate = setupPaddockLighting(renderer, scene)
    const vehicle = new T.Group()
    const contact = shadow.clone()
    contact.geometry = shadow.geometry.clone()
    contact.position.y = .005
    vehicle.add(contact)
    const patches = hubs.map(() => contact.clone())
    vehicle.add(...patches)
    vehicle.visible = false
    scene.add(vehicle)
    const orbit = document.getElementById('showroom')!
    let dirty = true

    const inspection = document.getElementById('garage-view')!
    const rearWheel = new T.Vector3(...hubs[3])
    let homeAngle: number | undefined
    let view = { angle: -.82, zoom: 1, x: 0, y: centerHeight }
    let motion: { start: number, from: typeof view, to: typeof view } | undefined
    let drag: { id: number, x: number, angle: number } | undefined

    function inspect(part: 'rear' | 'wheel' | 'body') {
        const { angle } = view
        homeAngle ??= angle
        const target = part === 'rear' ? Math.PI - .42 : part === 'wheel' ? 1.78 : -.88
        const rotation = angle + Math.atan2(Math.sin(target - angle), Math.cos(target - angle))
        const wheelX = rearWheel.x * Math.cos(target) + rearWheel.z * Math.sin(target)
        const to = part === 'wheel' ? { angle: rotation, zoom: 2.65, x: wheelX, y: .39 * tire }
            : part === 'rear' ? { angle: rotation, zoom: 1.38, x: .48 * span, y: .57 * height }
            : { angle: rotation, zoom: 1, x: 0, y: centerHeight }
        motion = { start: performance.now(), from: view, to }
        invalidate()
    }

    function endInspection() {
        if (homeAngle === undefined) return
        view = { angle: homeAngle, zoom: 1, x: 0, y: centerHeight }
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

    let paint: ReturnType<typeof createBodyPaint> | undefined
    let color: PaintId | undefined

    function setPaint(id: PaintId) {
        color = id
        paint?.(paintHex(id))
        invalidate()
    }

    let current: T.Group | undefined
    const materials = new Map<T.Material, T.Material>()

    function clearCar() {
        if (current) vehicle.remove(current)
        current = paint = undefined
        for (const material of materials.values()) material.dispose()
        materials.clear()
        vehicle.visible = false
    }

    function displayCar(body: T.Object3D,
        cabin: T.Object3D,
        wheels: T.Object3D[]) {
        clearCar()
        const scale = vehicleScale()
        span = scale.span
        height = scale.height
        tire = scale.tire
        centerHeight = .64 * height
        rearWheel.set(...hubs[3])
        view = { angle: homeAngle ?? view.angle, zoom: 1, x: 0, y: centerHeight }
        homeAngle = motion = drag = undefined
        const [width, , length] = shadowScale()
        contact.scale.set(.88 * width, 1, .92 * length)
        patches.forEach((patch, i) => {
            const [x, , z] = hubs[i]
            patch.scale.set(.2 * width, 1, .13 * tire / span * length)
            patch.position.set(x, .006, z)
        })

        const car = new T.Group()
        const shell = body.clone()
        const bodyGroup = createBodyGroup()
        bodyGroup.add(shell, cabin.clone())
        car.add(bodyGroup)
        wheels.forEach((wheel, i) => {
            const copy = wheel.clone()
            copy.position.set(...hubs[i])
            car.add(copy)
        })
        const copy = (material: T.Material) => {
            const existing = materials.get(material)
            if (existing) return existing
            const clone = material.clone()
            clone.clippingPlanes = null
            if (clone instanceof T.MeshStandardMaterial) {
                if (clone.name === 'brake_lights') clone.emissiveIntensity = .03
                if (clone.name === 'running_lights') clone.emissiveIntensity = 2
                clone.envMap = null
                if (clone.name === 'ext_body') {
                    clone.roughness = .24
                    clone.metalness = .38
                }
            }
            materials.set(material, clone)
            return clone
        }
        car.traverse(node => {
            if (!(node instanceof T.Mesh)) return
            node.castShadow = true
            node.material = Array.isArray(node.material) ? node.material.map(copy) : copy(node.material)
        })
        paint = createBodyPaint(shell)
        if (color) paint(paintHex(color))
        current = car
        vehicle.add(car)
        vehicle.visible = true
        invalidate()
    }

    let lightLevel = 1

    function draw(light = 1) {
        if (!dirty && !motion && light === lightLevel) return true
        animate()
        const { clientWidth: w, clientHeight: h } = renderer.domElement
        const inspecting = homeAngle !== undefined
        const box = (inspecting ? inspection : orbit).getBoundingClientRect()
        if (!box.width || !box.height) return false
        lightLevel = light
        illuminate(light)
        dirty = false
        const distance = 7.4 * Math.max(span, height * .88)
        const halfWidth = inspecting ? Math.max(2.75 * w / box.width, 1.15 * w / box.height) / view.zoom
            : Math.max(2.6, Math.min(2.83, 1.58 * w / h), 1.02 * w / box.height)
        camera.fov = 2 * Math.atan(halfWidth * h / (7.4 * w)) * 180 / Math.PI
        const { angle, x } = view
        const sin = Math.sin(angle)
        const cos = Math.cos(angle)
        camera.position.set(x * cos + distance * sin, inspecting ? .98 : .78, x * sin - distance * cos)
        camera.lookAt(x * cos, view.y, x * sin)
        const center = inspecting ? box.top + box.height * .5 : box.top + box.height * .53 + Math.max(0, box.height - w * .6) * .17
        const offset = inspecting ? (w - box.width) / 2 - box.left : w * .035 * Math.sin(2 * angle)
        camera.setViewOffset(w, h, offset, h / 2 - center, w, h)
        const shadows = renderer.shadowMap.enabled
        renderer.shadowMap.enabled = true
        try {
            renderer.render(scene, camera)
        } finally {
            renderer.shadowMap.enabled = shadows
        }
        return true
    }

    return { clearCar, displayCar, setPaint, invalidate, draw, inspect, endInspection }
}
