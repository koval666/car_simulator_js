import * as T from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { coupe, hubs, massCenter, mountHeight } from './coupe'
import type { Pose } from './poses'

const cyan = 0x58eafa
const green = 0x80ff9a
const road = new T.Plane(new T.Vector3(0,1,0), 0)
const newtonsPerMeter = 4000
const front = -coupe.wheelbase / 2 - coupe.frontOverhang

function buildEnvelope() {
    const body = new T.Group()
    const sections = [
        [0, .80, .51, .72], [.06, .96, .67, .82], [.20, 1, .78, .83],
        [.34, .99, .84, .85], [.50, .98, 1.27, .74],
        [.57, .97, coupe.height, .72], [.66, .98, 1.28, .73],
        [.84, 1, .92, .84], [.96, .99, .88, .89], [1, .90, .81, .83]
    ]
    const points: T.Vector3[] = []
    const indices: number[] = []
    for (const [fraction, shoulder, height, roof] of sections) {
        const z = front + fraction * coupe.length
        const shoulderHeight = Math.min(.77, height - .06)
        const side = [[.86, .15], [shoulder, .36], [shoulder, shoulderHeight], [roof, height]]
        const ring = [...side, ...side.slice().reverse().map(([x,y]) => [-x,y])]
        const offset = points.length
        for (const [x,y] of ring) points.push(new T.Vector3(x * coupe.width / 2, y, z))
        if (!offset) continue
        for (let i = 0; i < 8; i++) {
            const a = offset + i
            const b = offset + (i + 1) % 8
            indices.push(a-8, b-8, a, a, b-8, b)
        }
    }
    const end = points.length - 8
    for (let i = 1; i < 7; i++) {
        indices.push(0, i+1, i, end, end+i, end+i+1)
    }
    const shell = new T.BufferGeometry().setFromPoints(points)
    shell.setIndex(indices)
    shell.computeVertexNormals()
    body.add(new T.Mesh(shell, new T.MeshPhongMaterial({
        color: 0x298abb, transparent: true, opacity: .32, side: T.DoubleSide, depthWrite: false
    })))
    body.add(new T.LineSegments(new T.EdgesGeometry(shell, 5),
        new T.LineBasicMaterial({ color: 0x89d8ff, transparent: true, opacity: .8 })))
    for (const x of [-.52, .52]) {
        const lamp = new T.Mesh(new T.BoxGeometry(.32, .046, .05), new T.MeshBasicMaterial({ color: 0xeeffff }))
        lamp.position.set(x,.45,front)
        body.add(lamp)
    }
    return body
}

function buildWheel() {
    const wheel = new T.Group()
    const tire = new T.Mesh(new T.CylinderGeometry(coupe.radius, coupe.radius,
        coupe.tireWidth, 48), new T.MeshStandardMaterial({ color: 0x172331, clippingPlanes: [road] }))
    tire.rotation.z = Math.PI / 2
    wheel.add(tire)
    const rim = new T.MeshStandardMaterial({ color: 0xb7cfe3, metalness: .45 })
    for (const sign of [-1, 1]) {
        const face = new T.Group()
        face.position.x = sign * coupe.tireWidth / 2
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

function createWheelView([x,y,z]: typeof hubs[number]) {
    const assembly = new T.Group()
    const wheel = buildWheel()
    const hub = marker(.045, cyan)
    const ray = new T.Mesh(new T.CylinderGeometry(.007,.007,1,8),
        new T.MeshBasicMaterial({ color: cyan, transparent: true, depthTest: false, fog: false }))
    ray.renderOrder = 3
    assembly.add(wheel, hub, ray)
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
    function update(pose: Pose, state: Pose['wheels'][number]) {
        hub.position.y = state.travel
        wheel.position.y = state.travel
        wheel.rotation.set(-state.spin, state.steer, 0, 'YXZ')

        const origin = contact.position.set(x, mountHeight, z)
        origin.applyQuaternion(pose.orientation).add(pose.position)
        direction.set(0,-1,0).applyQuaternion(pose.orientation)
        const distance = direction.y < 0 ? -origin.y / direction.y : Infinity
        const reach = mountHeight - y + coupe.droop + coupe.radius
        const length = T.MathUtils.clamp(distance, 0, reach)
        ray.scale.y = length
        ray.position.y = mountHeight - y - length / 2

        contact.visible = state.load > 0
        if (!contact.visible) return
        origin.set(state.pressureX, 0, state.pressureZ)
        direction.set(-Math.sin(state.steer), 0, -Math.cos(state.steer))
        direction.applyQuaternion(pose.orientation).setY(0).normalize()
        contact.rotation.y = Math.atan2(-direction.x, -direction.z)
        sizeArrow(normal, state.load)
        sizeArrow(tangent, Math.hypot(state.fx, state.fy))
        if (tangent.visible) tangent.setDirection(direction.set(-state.fy,0,-state.fx).normalize())
    }
    return { assembly, contact, update }
}

export function createStand(canvas: HTMLCanvasElement) {
    const renderer = new T.WebGLRenderer({ canvas, antialias: true })
    const scene = new T.Scene()
    renderer.localClippingEnabled = true
    scene.background = new T.Color(0x091321)
    scene.fog = new T.FogExp2(0x091321, .088)
    const sun = new T.DirectionalLight(0xffffff, 3)
    sun.position.set(-4,6,-3)
    scene.add(sun, new T.HemisphereLight(0xdeefff, 0x8aa9d2, 2))
    const grid = new T.GridHelper(48,48,0x498099,0x233952)
    const axes = new T.AxesHelper(1)
    axes.position.set(1.55, .01, -1.8)
    const car = new T.Group()
    scene.add(grid, axes, car)
    car.add(buildEnvelope())
    const wheels = hubs.map(createWheelView)
    for (const wheel of wheels) {
        car.add(wheel.assembly)
        scene.add(wheel.contact)
    }
    const center = marker(.085, 0xffaf44)
    center.position.set(...massCenter)
    car.add(center)

    const camera = new T.OrthographicCamera(-1,1,1,-1,.01,80)
    const controls = new OrbitControls(camera, canvas)
    controls.enablePan = false
    controls.maxPolarAngle = Math.PI / 2
    controls.minZoom = .55
    controls.maxZoom = 3
    controls.target.set(0,.56,0)
    function setView(view: string) {
        if (view === 'plan') camera.position.set(0,7,.0001)
        else if (view === 'side') camera.position.set(-7,.56,0)
        else camera.position.set(-5,3.6,-4)
        camera.zoom = 1
        camera.updateProjectionMatrix()
        controls.update()
    }

    function resize() {
        const { clientWidth: width, clientHeight: height } = canvas
        renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
        renderer.setSize(width, height, false)
        const aspect = width / height
        const halfHeight = Math.max(2.38, 2.8 / aspect)
        camera.top = halfHeight
        camera.bottom = -halfHeight
        camera.right = halfHeight * aspect
        camera.left = -camera.right
        camera.updateProjectionMatrix()
    }
    resize()
    new ResizeObserver(resize).observe(canvas)
    function draw(pose: Pose) {
        car.position.copy(pose.position)
        car.quaternion.copy(pose.orientation)
        let totalTravel = 0
        for (let i = 0; i < wheels.length; i++) {
            wheels[i].update(pose, pose.wheels[i])
            totalTravel += pose.wheels[i].travel
        }
        center.position.y = massCenter[1] + totalTravel * coupe.wheelMass / coupe.mass
        renderer.render(scene, camera)
    }
    return { setView, draw }
}
