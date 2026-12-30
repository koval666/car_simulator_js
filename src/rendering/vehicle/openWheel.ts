import * as T from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { coupe, hubs, vehicleProfile, wheelAxles } from '../../vehicle/coupe'
import { openWheelDimensions } from '../../vehicle/openWheel'
import type { Point } from '../../vehicle/profile'

const sides = [-1, 1]

export function isOpenWheel() {
    return vehicleProfile.presentation?.kind === 'open-wheel'
}

function finishParts(group: T.Group) {
    const parts = new Map<T.Material, T.BufferGeometry[]>()
    for (const mesh of group.children) {
        if (!(mesh instanceof T.Mesh)) continue
        mesh.updateMatrix()
        const geometry = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry
        geometry.deleteAttribute('uv')
        geometry.applyMatrix4(mesh.matrix)
        const list = parts.get(mesh.material) ?? []
        list.push(geometry)
        parts.set(mesh.material, list)
    }
    group.clear()
    for (const [material, list] of parts) group.add(new T.Mesh(mergeGeometries(list), material))
}

type Section = [z: number, halfWidth: number, base: number, top: number]

function shell(material: T.Material, sections: Section[]) {
    const points: number[] = []
    const indices: number[] = []
    const contour = [[-.78,0],[.78,0],[1,.18],[.97,.72],[.75,.95],[0,1],[-.75,.95],[-.97,.72],[-1,.18]]
    const n = contour.length
    for (const [z, w, base, top] of sections) {
        const offset = points.length / 3
        for (const [x, y] of contour) points.push(x * w, base + y * (top - base), z)
        if (!offset) continue
        for (let i = 0; i < n; i++) {
            const a = offset + i, b = offset + (i + 1) % n
            indices.push(a - n, b - n, a, a, b - n, b)
        }
    }
    for (const start of [0, (sections.length - 1) * n]) {
        const offset = points.length / 3
        points.push(...points.slice(3 * start, 3 * (start + n)))
        for (let i = 1; i < n - 1; i++) {
            if (start) indices.push(offset, offset + i, offset + i + 1)
            else indices.push(offset, offset + i + 1, offset + i)
        }
    }
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.Float32BufferAttribute(points, 3))
    geometry.setIndex(indices)
    geometry.computeVertexNormals()
    return new T.Mesh(geometry, material)
}

function block(material: T.Material,
    size: T.Vector3Tuple,
    position: T.Vector3Tuple,
    pitch = 0) {
    const mesh = new T.Mesh(new T.BoxGeometry(...size), material)
    mesh.position.set(...position)
    mesh.rotation.x = pitch
    return mesh
}

export function buildSlick({ radius, width }: typeof coupe.front.tire, road: T.Plane) {
    const wheel = new T.Group()
    const rubber = new T.MeshStandardMaterial({ color: 0x22232a, roughness: .89, clippingPlanes: [road] })
    const alloy = new T.MeshStandardMaterial({ color: 0x8395a3, metalness: .46, roughness: .31 })
    const dark = new T.MeshStandardMaterial({ color: 0x30343b, metalness: .36 })
    const accent = new T.MeshStandardMaterial({ color: 0xffba48 })
    const half = width / 2
    const rim = radius * .62
    const profile = [
        [rim, -half], [radius * .92, -half], [radius * .985, -half * .94], [radius, -half * .82],
        [radius, half * .82], [radius * .985, half * .94], [radius * .92, half], [rim, half]
    ].map(([x,y]) => new T.Vector2(x,y))
    const tire = new T.LatheGeometry(profile, 56).rotateZ(Math.PI / 2)
    wheel.add(new T.Mesh(tire, rubber))
    const barrel = new T.CylinderGeometry(rim, rim, width, 48, 1, true).rotateZ(Math.PI / 2)
    wheel.add(new T.Mesh(barrel, new T.MeshStandardMaterial({ color: 0x383e45, side: T.BackSide })))
    wheel.add(new T.Mesh(new T.CylinderGeometry(rim, rim, width * .76, 48).rotateZ(Math.PI / 2), dark))
    for (const side of sides) {
        const x = side * half
        const ring = new T.TorusGeometry(rim, .009, 8, 48).rotateY(Math.PI / 2).translate(x, 0, 0)
        wheel.add(new T.Mesh(ring, alloy))
        const stripe = new T.TorusGeometry(radius * .83, .003, 6, 56).rotateY(Math.PI / 2).translate(x, 0, 0)
        wheel.add(new T.Mesh(stripe, accent))
        for (let i = 0; i < 10; i++) {
            const spoke = new T.BoxGeometry(.021, rim * .86, .017)
            spoke.translate(side * (half - .012), rim * .55, 0).rotateX(i * Math.PI / 5)
            wheel.add(new T.Mesh(spoke, alloy))
        }
        const nut = new T.CylinderGeometry(.034, .034, .035, 6).rotateZ(Math.PI / 2).translate(x, 0, 0)
        wheel.add(new T.Mesh(nut, accent))
    }
    finishParts(wheel)
    return wheel
}

function suspension(body: T.Group, material: T.Material, bodyMatrix: T.Matrix4) {
    const toBody = bodyMatrix.clone().invert()
    const arm = new T.CylinderGeometry(.013, .013, 1, 8)
    const up = new T.Vector3(0,1,0)
    const delta = new T.Vector3()
    return hubs.map(([x,y,z], index) => {
        const { linkage } = wheelAxles[index]
        if (!linkage || 'strutCar' in linkage) throw new Error('Для открытых колёс нужны точки крепления DWB')
        const side = Math.sign(x)
        const origin = new T.Vector3(x,y,z)
        const offset = ([inward, vertical, forward]: Point) => new T.Vector3(-side * inward, vertical, -forward)
        function link(fixed: Point, joint: Point) {
            const mount = offset(fixed).add(origin)
            const rod = new T.Mesh(arm, material)
            const support = block(material, [Math.abs(mount.x), .026, .026], [mount.x / 2, mount.y, mount.z])
            body.add(rod, support)
            return { rod, mount, end: offset(joint) }
        }
        const links = [
            link(linkage.upperFront, linkage.upperJoint), link(linkage.upperRear, linkage.upperJoint),
            link(linkage.lowerFront, linkage.lowerJoint), link(linkage.lowerRear, linkage.lowerJoint)
        ]
        function followHub(center: T.Vector3, travel: number, rotation: T.Quaternion) {
            for (const { rod, mount, end } of links) {
                delta.copy(end).applyQuaternion(rotation).add(center)
                delta.y += travel
                delta.applyMatrix4(toBody).sub(mount)
                rod.position.copy(mount).addScaledVector(delta, .5)
                rod.scale.y = delta.length()
                rod.quaternion.setFromUnitVectors(up, delta.normalize())
            }
        }
        followHub(origin, 0, new T.Quaternion())
        return followHub
    })
}

function buildFloor(body: T.Group, material: T.Material) {
    const { height, wheelbase, front, rear } = coupe
    let base = Infinity
    for (const { center: [x,y,z], size: [w,h,d] } of coupe.floorColliders!) {
        const bottom = y - h / 2
        const depth = Math.min(h, height * .045)
        base = Math.min(base, bottom + depth * .75)
        const shape = new T.Shape()
        const start = z - d / 2, end = z + d / 2
        const outline: T.Vector2[] = []
        for (const side of sides) {
            const edge = x + side * w / 2
            const points = [new T.Vector2(edge, start)]
            for (const axle of [front, rear]) {
                const center = axle === front ? -wheelbase / 2 : wheelbase / 2
                const limit = (axle.track - axle.tire.width) / 2 - .025
                if (edge * side <= limit) continue
                const from = center - axle.tire.radius, to = center + axle.tire.radius
                if (to <= start || from >= end) continue
                if (from > start) points.push(new T.Vector2(edge, from))
                else points.pop()
                points.push(new T.Vector2(side * limit, Math.max(start, from)),
                    new T.Vector2(side * limit, Math.min(end, to)))
                if (to < end) points.push(new T.Vector2(edge, to))
            }
            if (points.at(-1)!.y < end) points.push(new T.Vector2(edge, end))
            outline.push(...(side < 0 ? points : points.reverse()))
        }
        shape.setFromPoints(outline)
        const geometry = new T.ExtrudeGeometry(shape, { depth, bevelEnabled: false })
        geometry.rotateX(Math.PI / 2).translate(0, bottom + depth, 0)
        body.add(new T.Mesh(geometry, material))
    }
    return base
}

function buildWings(body: T.Group, paint: T.Material, carbon: T.Material, trim: T.Material, dimensions: ReturnType<typeof openWheelDimensions>) {
    const { nose, tail } = dimensions
    const { wingHalfWidth, wingBottom, rearWingHalfWidth, rearWingTop } = dimensions
    const span = 2 * wingHalfWidth, rearSpan = 2 * rearWingHalfWidth
    const chord = Math.min(.18, coupe.frontOverhang * .48)
    const h = coupe.height
    body.add(block(carbon, [span - .036, .034 * h, chord], [0, wingBottom + .017 * h, nose + chord / 2]))
    body.add(block(paint, [span - .036, .028 * h, chord * .55], [0, .21 * h, nose + chord * .7], -.26))
    body.add(block(carbon, [rearSpan - .038, .04 * h, .24], [0, .846 * h, tail - .125], -.19))
    body.add(block(paint, [rearSpan - .038, .034 * h, .105], [0, .932 * h, tail - .057], -.28))
    for (const side of sides) {
        body.add(block(paint, [.018, .18 * h, chord], [side * (span / 2 - .009), wingBottom + .09 * h, nose + chord / 2]))
        body.add(block(carbon, [.021, .21 * h, chord * .42], [side * .053, .232 * h, nose + chord * .55]))
        body.add(block(carbon, [.024, .55 * h, .104], [side * .072, .572 * h, tail - .128], -.11))
        body.add(block(trim, [.019, .25 * h, .275], [side * (rearWingHalfWidth - .0095), rearWingTop - .125 * h, tail - .1375]))
    }
}

function buildCockpit(carbon: T.Material, trim: T.Material) {
    const cabin = new T.Group()
    const rim = new T.Group()
    const h = coupe.height, b = coupe.wheelbase
    const pad = new T.MeshStandardMaterial({ color: 0x343842 })
    cabin.add(block(pad, [.34, h * .46, .087], [0, h * .40, b * .082], .22))
    cabin.add(block(carbon, [.39, h * .14, b * .25], [0, h * .22, -b * .033]))
    cabin.add(block(carbon, [.06, .06, b * .065], [0, h * .49, -b * .132]))
    rim.position.set(0, h * .49, -b * .103)
    rim.rotation.x = -.24
    rim.add(block(carbon, [.28, .129, .036], [0,0,0]))
    for (const side of sides) {
        rim.add(block(pad, [.047, .181, .053], [side * .13,0,0]))
        rim.add(block(trim, [.024, .024, .011], [side * .089,.028,.021]))
    }
    rim.add(block(pad, [.122,.047,.008], [0,.008,.02]))
    finishParts(rim)
    const screen = new T.MeshBasicMaterial({ color: 0x71dfde })
    const bar = block(screen, [.11,.019,.003], [0,.008,.025])
    bar.geometry.translate(.055,0,0)
    bar.position.x = -.055
    rim.add(bar)
    function setRpm(rpm: number) {
        bar.scale.x = T.MathUtils.clamp(Math.round(rpm) / vehicleProfile.engine.revLimit, 0, 1)
        screen.color.setHex(bar.scale.x === 1 ? 0xff462b : 0x71dfde)
    }

    finishParts(cabin)
    cabin.add(rim)
    const eyes = new T.Vector3(0, h * .845, b * .049)
    return { cabin, rim, eyes, setRpm }
}

export function buildOpenWheel(bodyMatrix: T.Matrix4) {
    const { width, height, wheelbase } = coupe
    const dimensions = openWheelDimensions(coupe, coupe.front)
    const { nose, tail } = dimensions
    const body = new T.Group()
    const paint = new T.MeshStandardMaterial({ name: 'ext_body', color: 0x008798, roughness: .28, metalness: .24 })
    const carbon = new T.MeshStandardMaterial({ color: 0x202631, metalness: .18, roughness: .53 })
    const trim = new T.MeshStandardMaterial({ color: 0xffac35, roughness: .34 })
    const intake = new T.MeshStandardMaterial({ color: 0x090f16 })
    const brake = new T.MeshStandardMaterial({ name: 'brake_lights', color: 0x91252c, emissive: 0xff1810, emissiveIntensity: .03 })
    const h = height, b = wheelbase, w = width
    const base = buildFloor(body, carbon)
    buildWings(body, paint, carbon, trim, dimensions)

    body.add(shell(paint, [
        [nose + .016, .045*w, .29*h, .38*h],
        [-.5*b, .091*w, .21*h, dimensions.noseTop],
        [-.31*b, .115*w, base, .55*h],
        [-.165*b, .154*w, base, .62*h],
        [-.145*b, .154*w, base, .612*h]
    ]))
    body.add(shell(paint, [
        [.079*b, .158*w, base, .61*h],
        [.16*b, .175*w, base, .65*h],
        [.34*b, .15*w, base, .52*h],
        [.5*b, .112*w, .145*h, .49*h],
        [tail - .018, .07*w, .18*h, .365*h]
    ]))
    body.add(shell(paint, [
        [.11*b, .078*w, .55*h, .98*h],
        [dimensions.intakeZ, .076*w, .57*h, h],
        [.233*b, .06*w, .52*h, .86*h],
        [.493*b, .024*w, .4*h, .495*h]
    ]))
    body.add(block(intake, [.096*w, .15*h, .018], [0, .854*h, .11*b]))
    body.add(block(brake, [.11,.064,.022], [0, .28*h, tail - .011]))

    for (const side of sides) {
        const rail = shell(paint, [
            [dimensions.cockpitFrontZ, .034*w, base + .008, dimensions.cockpitFrontTop],
            [-.072*b, .031*w, base, .566*h],
            [.023*b, .035*w, base, .56*h],
            [dimensions.cockpitRearZ, .046*w, base + .006, dimensions.cockpitRearTop]
        ])
        rail.position.x = side * dimensions.cockpitHalfWidth
        body.add(rail)
        const pod = shell(paint, [
            [-.235*b, .107*w, .135*h, .432*h],
            [-.16*b, .121*w, base + .002, .465*h],
            [.13*b, .123*w, base + .002, .412*h],
            [.31*b, .081*w, base + .003, .33*h],
            [.355*b, .048*w, base + .004, .26*h]
        ])
        pod.position.x = side * .216*w
        body.add(pod)
        body.add(block(intake, [.163*w,.156*h,.015], [side * .216*w,.288*h,-.235*b]))
        body.add(block(carbon, [.087*w,.018,.024], [side * .177*w,.57*h,-.167*b]))
        body.add(block(trim, [.069*w,.072*h,.066], [side * .214*w,.616*h,-.167*b]))
        body.add(block(carbon, [.056*w,.052*h,.008], [side * .214*w,.616*h,-.167*b+.034]))
    }

    finishParts(body)
    const arms = suspension(body, carbon, bodyMatrix)
    const lights = new Set([brake])
    return { body, arms, lights, ...buildCockpit(carbon, trim) }
}
