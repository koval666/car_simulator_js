import {
    BoxGeometry, CanvasTexture, Color, DodecahedronGeometry, Group, InstancedMesh,
    Matrix4, Mesh, MeshBasicMaterial, MeshLambertMaterial, PlaneGeometry, SRGBColorSpace,
} from 'three'
import { bounds, storeBox } from '../../world/parking/parking'

const graphite = 0x30424b
const orange = 0xf96a1c
const ivory = 0xeeeade

function createBatch(geometry: BoxGeometry | DodecahedronGeometry) {
    const transforms: Matrix4[] = []
    const colors: Color[] = []

    function add(color: number, x: number, y: number, z: number, width: number, height: number, depth: number) {
        transforms.push(new Matrix4().makeScale(width, height, depth).setPosition(x, y, z))
        colors.push(new Color(color))
    }

    function createMesh() {
        const mesh = new InstancedMesh(geometry, new MeshLambertMaterial(), transforms.length)
        transforms.forEach((transform, i) => {
            mesh.setMatrixAt(i, transform)
            mesh.setColorAt(i, colors[i])
        })
        return mesh
    }

    return { add, createMesh }
}

type AddBox = ReturnType<typeof createBatch>['add']

function createPanel(width: number, height: number, paint: (ctx: CanvasRenderingContext2D) => void) {
    const canvas = document.createElement('canvas')
    canvas.width = 2048
    canvas.height = 384
    paint(canvas.getContext('2d')!)

    const map = new CanvasTexture(canvas)
    map.colorSpace = SRGBColorSpace
    map.anisotropy = 4
    return new Mesh(new PlaneGeometry(width, height), new MeshBasicMaterial({ map }))
}

function paintSign(ctx: CanvasRenderingContext2D) {
    ctx.fillStyle = '#233742'
    ctx.fillRect(0, 0, 2048, 384)
    ctx.fillStyle = '#ff7022'
    ctx.beginPath()
    ctx.arc(206, 230, 141, -0.2, Math.PI - 0.2)
    ctx.fill()
    ctx.fillStyle = '#a6d64e'
    ctx.beginPath()
    ctx.ellipse(251, 113, 84, 38, -0.68, 0, 2 * Math.PI)
    ctx.fill()
    ctx.fillStyle = '#fffdf3'
    ctx.font = '900 297px Arial, sans-serif'
    ctx.textAlign = 'center'
    for (const [i, letter] of Array.from('MARKET').entries()) {
        ctx.fillText(letter, 540 + i * 266, 299)
    }
}

function paintWindows(ctx: CanvasRenderingContext2D) {
    const sky = ctx.createLinearGradient(0, 0, 0, 384)
    sky.addColorStop(0, '#203540')
    sky.addColorStop(0.26, '#507288')
    sky.addColorStop(0.62, '#9cbccc')
    sky.addColorStop(0.63, '#536a72')
    sky.addColorStop(1, '#293741')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, 2048, 384)

    ctx.fillStyle = '#304e50ac'
    for (let i = 0; i < 38; i++) {
        ctx.beginPath()
        ctx.arc(i * 57, 234, 46 + 36 * Math.sin(i * 1.7), Math.PI, 2 * Math.PI)
        ctx.fill()
    }

    for (let x = 0; x < 2048; x += 256) {
        ctx.fillStyle = '#fff1c6'
        ctx.fillRect(x + 46, 73, 164, 5)
        ctx.fillStyle = '#f8f7dd91'
        ctx.fillRect(x + 77, 127, 102, 3)
        ctx.fillStyle = '#1e373cd9'
        ctx.fillRect(x + 3, 182, 250, 202)
        for (let y = 190; y < 365; y += 43) {
            ctx.fillStyle = '#b6c4c35c'
            ctx.fillRect(x, y + 29, 256, 4)
            for (let i = 0; i < 15; i++) {
                ctx.fillStyle = ['#ed9e5866', '#fff2c752', '#9bab6c61'][(i + y) % 3]
                ctx.fillRect(x + 8 + i * 16, y + i % 5, 13, 26 - i % 5)
            }
        }
    }
    ctx.fillStyle = '#ffffff16'
    ctx.transform(1, 0, -0.48, 1, 0, 0)
    for (const x of [278, 856, 1670]) {
        ctx.fillRect(x, 0, 76, 384)
        ctx.fillRect(x + 94, 0, 24, 384)
    }
}

function addStore(group: Group, box: AddBox) {
    const { minX, maxX, minZ, maxZ: front } = storeBox
    const width = maxX - minX
    const depth = front - minZ
    const z = minZ + depth / 2

    box(ivory, 0, 3.8, z - 0.7, width, 7.6, depth - 1.4)
    box(graphite, 0, 7.65, z - 0.6, width, 0.18, depth - 1.2)
    box(graphite, 0, 2, front - 1.2, width, 4, 0.4)
    box(orange, 0, 4.08, front - 0.7, width, 0.32, 1.4)
    box(graphite, 0, 3.84, front - 0.7, width, 0.16, 1.4)

    for (let x = minX + 2; x < maxX; x += 2) {
        box(0xb1b2ad, x, 5.92, front - 1.39, 0.026, 3.36, 0.04)
    }

    const windows = createPanel(20, 3.5, paintWindows)
    for (const x of [-30, -10, 10, 30]) {
        const panel = windows.clone()
        panel.position.set(x, 1.95, front - 0.98)
        group.add(panel)
    }

    for (let x = -40; x <= 40; x += 2) {
        const post = x % 10 === 0
        box(post ? ivory : graphite, x, 1.9, front - 0.9, post ? 0.4 : 0.09, 3.8, post ? 1 : 0.22)
    }
    box(graphite, 0, 2.89, front - 0.92, 80, 0.09, 0.15)
    box(0xe8ece0, 0, 1.24, front - 0.94, 80, 0.046, 0.04)

    box(graphite, 0, 6.32, front - 0.81, 21, 4.16, 1.56)
    const sign = createPanel(20.8, 3.9, paintSign)
    sign.position.set(0, 6.32, front)
    group.add(sign)

    for (const side of [-1, 1]) {
        for (const x of [11.8, 42.2]) {
            box(0x74412b, side * x, 3.8, front - 1, 3.5, 7.6, 0.8)
            for (let i = -7; i <= 7; i++) {
                box(0xcc8851, side * x + i * 0.22, 3.8, front - 0.5, 0.14, 7.6, 0.23)
            }
        }

        const door = side * 4
        box(orange, door, 3.1, front - 0.42, 6.2, 0.46, 0.84)
        box(0x28414d, door, 1.43, front - 0.54, 6, 2.86, 0.16)
        for (let i = 0; i < 4; i++) {
            const x = door + (i - 1.5) * 1.5
            box(i === 1 || i === 2 ? 0x45616b : 0x597b88, x, 1.44, front - 0.42, 1.42, 2.68, 0.1)
            box(ivory, x, 1.2, front - 0.34, 1.41, 0.09, 0.05)
            box(orange, x, 1.1, front - 0.34, 1.41, 0.06, 0.05)
        }
    }
}

function addPerimeter(box: AddBox, crown: AddBox) {
    box(0x80a553, 0, -0.16, 0, 400, 0.28, 400)
    box(0x676c6d, 0, -0.04, bounds + 50, 8, 0.08, 100)
    for (const side of [-1, 1]) {
        function alongEdge(distance: number,
            y: number,
            offset: number,
            length: number,
            height: number,
            depth: number,
            color: number) {
            const edge = side * (bounds + offset)
            box(color, distance, y, edge, length, height, depth)
            box(color, edge, y, distance, depth, height, length)
        }

        for (const dir of [-1, 1]) {
            const middle = dir * (bounds + 4) / 2
            alongEdge(middle, 0.14, 0.2, bounds - 4, 0.28, 0.4, 0xc8c9bc)
            alongEdge(middle, 0.68, 0.2, bounds - 4, 0.19, 0.12, 0x98a8aa)
            alongEdge(middle, 0.6, 4, bounds - 4, 1.2, 2, 0x568134)
        }

        for (let d = -bounds; d <= bounds; d += 4) {
            if (d === 0) continue
            alongEdge(d, 0.48, 0.25, 0.15, 0.96, 0.16, graphite)
            alongEdge(d, 0.88, 0.25, 0.16, 0.13, 0.17, orange)
            if (Math.abs(d) % 20 !== 12) continue

            alongEdge(d, 3.6, 1.6, 0.14, 7.2, 0.14, graphite)
            alongEdge(d, 7.2, 0.98, 0.52, 0.16, 1.65, graphite)
            alongEdge(d, 7.1, 0.75, 0.47, 0.05, 1.08, ivory)
        }

        for (let d = -56; d <= 56; d += 8) {
            if (d === 0) continue
            const h = 6 + 1.7 * Math.cos(d * 3 + side)
            const offset = 7 + Math.sin(d)
            alongEdge(d, h / 2, offset, 0.42, h, 0.42, 0x634d39)
            for (const i of [-1, 0, 1]) {
                const color = i === 0 ? 0x76a53e : i < 0 ? 0x51822e : 0x638e38
                const y = h - Math.abs(i) * 1.6
                const edge = side * (bounds + offset + i)
                crown(color, d + 1.6 * i, y, edge, 2.3, 3, 2.3)
                crown(color, edge, y, d + 1.6 * i, 2.3, 3, 2.3)
            }
        }

        for (let d = -108; d <= 108; d += 24) {
            const h = 13 + 7 * Math.sin(d + side)
            alongEdge(d, h / 2, 46, 19, h, 16, d % 72 === 12 ? 0xc68a66 : 0xd9d3be)
            alongEdge(d, h, 46, 19.4, 0.42, 16.4, 0x889599)
            for (let y = h - 2; y > 2; y -= 3) {
                for (let i = -8; i <= 8; i += 4) {
                    alongEdge(d + i, y, 38, 2.1, 1.5, 0.2, 0x69818b)
                }
            }
        }
    }

    for (const side of [-1, 1]) {
        box(0xc8c9bc, side * (bounds + 0.2), 0.14, 0, 0.4, 0.28, 8)
        box(0x98a8aa, side * (bounds + 0.2), 0.68, 0, 0.12, 0.19, 8)
    }
    box(0xc8c9bc, 0, 0.14, -bounds - 0.2, 8, 0.28, 0.4)
    box(orange, -3.8, 0.65, bounds + 0.3, 0.6, 1.3, 0.6)
    box(ivory, 0, 1, bounds + 0.12, 8, 0.17, 0.2)
    for (let x = -3.5; x < 4; x++) {
        box(0xe43523, x, 1, bounds + 0.12, 0.48, 0.18, 0.22)
    }
}

export function createMarket(): Group {
    const group = new Group()
    const boxes = createBatch(new BoxGeometry())
    const trees = createBatch(new DodecahedronGeometry())
    addStore(group, boxes.add)
    addPerimeter(boxes.add, trees.add)
    group.add(boxes.createMesh(), trees.createMesh())
    return group
}
