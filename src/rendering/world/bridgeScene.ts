import * as T from 'three'
import type { DriveScene } from '../scene'
import type { BridgeSection } from '../../world/tracks/bridge'
import type { Quality } from '../../world/tracks/trackPackage'
import type { TrackSurface } from '../../world/tracks/trackSurface'
import { addDaylight, createContactShadows, projectContactShadow } from './trackScene'

function makeTexture(road: boolean, size: number, random: () => number) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const ctx = canvas.getContext('2d')!
    const pixels = ctx.createImageData(size, size)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = x / size
            const roughness = (random() - .5) * (road ? 33 : 62)
            const wear = road ? 9 * Math.cos(u * Math.PI * 12) + 3 * Math.sin(u * 503) : 0
            const level = roughness + wear
            const i = (y * size + x) * 4
            pixels.data[i] = (road ? 83 : 100) + level
            pixels.data[i + 1] = (road ? 85 : 125) + level
            pixels.data[i + 2] = (road ? 87 : 63) + level
            pixels.data[i + 3] = 255
        }
    }
    ctx.putImageData(pixels, 0, 0)
    ctx.scale(size / 12, size / 12)
    if (road) {
        for (const edge of [0, 11.55]) {
            for (let i = 0; i < 8; i++) {
                ctx.fillStyle = i % 2 ? '#ebede5df' : '#ce3925ef'
                ctx.fillRect(edge, i * 1.5, .45, 1.5)
            }
        }
        ctx.fillStyle = '#ffffeee0'
        for (const x of [.56, 11.28]) ctx.fillRect(x, 0, .16, 12)
        ctx.fillRect(5.93, 3, .14, 4)
    } else {
        ctx.fillStyle = '#344b191c'
        ctx.fillRect(0, 0, 6, 12)
    }
    const map = new T.CanvasTexture(canvas)
    map.colorSpace = T.SRGBColorSpace
    map.wrapS = map.wrapT = T.RepeatWrapping
    map.anisotropy = 4
    return map
}

function createRoad(sections: readonly BridgeSection[], texture: T.Texture) {
    const vertices: number[] = []
    const uv: number[] = []
    const indices: number[] = []
    let distance = 0
    const point = new T.Vector3()
    const previous = new T.Vector3().fromArray(sections[0].center)
    for (let i = 0; i <= sections.length; i++) {
        const section = sections[i % sections.length]
        point.fromArray(section.center)
        distance += point.distanceTo(previous)
        previous.copy(point)
        vertices.push(...section.left, ...section.right)
        uv.push(0, distance, 1, distance)
        const n = i * 2
        if (i) indices.push(n - 2, n - 1, n, n, n - 1, n + 1)
    }
    texture.repeat.y = Math.round(distance / 12) / distance
    const geometry = new T.BufferGeometry()
    geometry.setIndex(indices)
    geometry.setAttribute('position', new T.Float32BufferAttribute(vertices, 3))
    geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
    geometry.computeVertexNormals()
    const material = new T.MeshLambertMaterial({ map: texture })
    const road = new T.Mesh(geometry, material)
    road.receiveShadow = true
    return road
}

function buildDeck(sections: readonly BridgeSection[]) {
    const positions: number[] = []
    const colors: number[] = []
    const color = new T.Color()
    function quad(a: T.Vector3, b: T.Vector3, c: T.Vector3, d: T.Vector3, hex: number) {
        color.setHex(hex)
        for (const point of [a, b, c, c, b, d]) {
            positions.push(point.x, point.y, point.z)
            colors.push(color.r, color.g, color.b)
        }
    }

    for (const [i, section] of sections.entries()) {
        const next = sections[(i + 1) % sections.length]
        const bottom = (s: BridgeSection) => Math.max(-.65, -.12 - s.center[1])
        const left = new T.Vector3().fromArray(section.left).setY(section.center[1] + bottom(section))
        const right = new T.Vector3().fromArray(section.right).setY(section.center[1] + bottom(section))
        const nextLeft = new T.Vector3().fromArray(next.left).setY(next.center[1] + bottom(next))
        const nextRight = new T.Vector3().fromArray(next.right).setY(next.center[1] + bottom(next))
        if (section.center[1] > .53 || next.center[1] > .53) quad(right, left, nextRight, nextLeft, 0x80848c)
        for (const side of ['left', 'right'] as const) {
            function edge(s: BridgeSection, h: number, offset: number) {
                const p = new T.Vector3().fromArray(s[side])
                return p.lerp(new T.Vector3().fromArray(s.center), -offset / 6).setY(p.y + h)
            }
            const stripe = Math.floor(i / 4) % 2 ? 0xe2e4df : 0xd7452c
            const bands = [
                [.16, 0, stripe], [.68, 0, 0x323941],
                [.74, 0, 0xbec4c8], [.9, 0, 0xe3e6e4], [.9, .26, 0x999fa2],
                [0, .26, 0x445267]
            ]
            let a = edge(section, 0, 0)
            let b = edge(next, 0, 0)
            for (const [h, offset, paint] of bands) {
                const c = edge(section, h, offset)
                const d = edge(next, h, offset)
                quad(a, b, c, d, paint)
                a = c
                b = d
            }
            quad(a, b, side === 'left' ? left : right, side === 'left' ? nextLeft : nextRight, 0x53657a)
        }
    }
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
    geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3))
    geometry.computeVertexNormals()
    const deck = new T.Mesh(geometry, new T.MeshLambertMaterial({ vertexColors: true, side: T.DoubleSide }))
    deck.receiveShadow = deck.castShadow = true
    return deck
}

function createPiers(sections: readonly BridgeSection[]) {
    const supports = sections.filter(({ center: [x, y, z] }, i) =>
        i % 10 === 0 && y > 1 && Math.abs(x + z) > 15)
    const piers = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1),
        new T.MeshLambertMaterial({ color: 0xb1b1a9 }), supports.length * 3)
    const block = new T.Object3D()
    let index = 0
    for (const { left, right, center } of supports) {
        const height = center[1] - .65
        block.rotation.y = Math.atan2(left[2] - right[2], right[0] - left[0])
        block.scale.set(11.7, .52, 1.45)
        block.position.fromArray(center).setY(height - .12)
        block.updateMatrix()
        piers.setMatrixAt(index++, block.matrix)
        for (const side of [left, right]) {
            block.position.fromArray(side).lerp(new T.Vector3().fromArray(center), .38)
            block.position.y = (height - .44) / 2
            block.scale.set(1.1, height - .20, 1.25)
            block.updateMatrix()
            piers.setMatrixAt(index++, block.matrix)
        }
    }
    piers.castShadow = piers.receiveShadow = true
    return piers
}

function createPark(random: () => number) {
    const park = new T.Group()
    const count = 450
    const trunks = new T.InstancedMesh(new T.CylinderGeometry(.16, .29, 1, 6),
        new T.MeshLambertMaterial({ color: 0x695039 }), count)
    const crowns = new T.InstancedMesh(new T.IcosahedronGeometry(1, 1),
        new T.MeshLambertMaterial({ flatShading: true }), count)
    const tree = new T.Object3D()
    const color = new T.Color()
    for (let i = 0; i < count; i++) {
        const angle = random() * Math.PI * 2
        const radius = 1 + random() * .83
        const size = 2.5 + random() * 4
        tree.position.set(Math.cos(angle) * radius * 142, size * .48 - .1, Math.sin(angle) * radius * 101)
        tree.scale.set(1, size, 1)
        tree.rotation.y = angle
        tree.updateMatrix()
        trunks.setMatrixAt(i, tree.matrix)
        tree.position.y += size * .85
        tree.scale.set(size * .62, size, size * .7)
        tree.updateMatrix()
        crowns.setMatrixAt(i, tree.matrix)
        crowns.setColorAt(i, color.setHSL(.21 + random() * .11, .36, .07 + random() * .12))
    }
    trunks.castShadow = crowns.castShadow = true
    park.add(trunks, crowns)
    return park
}

export function createBridgeScene(sections: readonly BridgeSection[],
    surface: TrackSurface,
    quality: Quality): DriveScene {

    let seed = 86
    function random() {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 4294967296
    }
    const mesh = new T.Group()
    const asphalt = makeTexture(true, quality === 'high' ? 1024 : 512, random)
    const grass = makeTexture(false, 512, random)
    grass.repeat.set(72, 72)
    const lawn = new T.Mesh(new T.PlaneGeometry(1152, 1152), new T.MeshLambertMaterial({ map: grass }))
    lawn.rotation.x = -Math.PI / 2
    lawn.position.y = -.1
    lawn.receiveShadow = true
    const road = createRoad(sections, asphalt)
    const shadows = createContactShadows()
    road.material.onBeforeCompile = shader => projectContactShadow(shader, shadows)
    const deck = buildDeck(sections)
    mesh.add(road, deck, createPiers(sections), lawn, createPark(random))
    const shadow = addDaylight(mesh, new T.Box3().setFromObject(road))

    const ray = new T.Raycaster()
    const hits: T.Intersection[] = []
    function limitCamera(eye: T.Vector3, target: T.Vector3) {
        const { origin, direction } = ray.ray
        origin.copy(target).y += .56
        direction.subVectors(eye, origin)
        ray.far = direction.length()
        direction.normalize()
        hits.length = 0
        ray.intersectObject(deck, false, hits)
        if (hits.length) eye.copy(origin).addScaledVector(direction, Math.max(.1, hits[0].distance - .25))
    }

    function dispose() {
        shadow.dispose()
        asphalt.dispose()
        grass.dispose()
        mesh.traverse(node => {
            if (node instanceof T.InstancedMesh) node.dispose()
            if (!(node instanceof T.Mesh)) return
            node.geometry.dispose()
            node.material.dispose()
        })
    }

    return {
        mesh, heightAt: surface.heightAt.bind(surface), limitCamera, walls: surface.walls, quality,
        updateContactShadow: shadows.update, dispose
    }
}
