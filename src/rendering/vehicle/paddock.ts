import * as T from 'three'

function noise(seed: number) {
    return () => {
        seed = seed * 16807 % 2147483647
        return seed / 2147483647
    }
}

function asphalt() {
    const tile = document.createElement('canvas')
    tile.width = tile.height = 1024
    const ctx = tile.getContext('2d')!
    const pixels = ctx.createImageData(tile.width, tile.height)
    const random = noise(86)
    for (let i = 0; i < pixels.data.length; i += 4) {
        const value = 65 + 38 * random() + 20 * random()
        pixels.data[i] = value
        pixels.data[i + 1] = value + 1
        pixels.data[i + 2] = value + 4
        pixels.data[i + 3] = 255
    }
    ctx.putImageData(pixels, 0, 0)
    ctx.fillStyle = '#e5e3d3bb'
    for (const x of [0, 256, 512, 768]) {
        ctx.fillRect(x, 260, 10, 504)
        ctx.fillRect(x, 260, 256, 10)
    }
    const map = new T.CanvasTexture(tile)
    map.colorSpace = T.SRGBColorSpace
    map.wrapS = map.wrapT = T.RepeatWrapping
    map.repeat.set(5, 5)
    map.offset.set(.125, 0)
    map.anisotropy = 8
    const ground = new T.Mesh(new T.PlaneGeometry(60, 60), new T.MeshLambertMaterial({ map }))
    ground.rotation.x = -Math.PI / 2
    ground.receiveShadow = true
    return ground
}

function garageNumbers() {
    const canvas = document.createElement('canvas')
    canvas.width = 2048
    canvas.height = 64
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#1b2633'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.font = 'italic 900 46px Arial'
    for (let i = 0; i < 8; i++) {
        const x = i * 256
        ctx.fillStyle = '#18bdc4'
        ctx.fillRect(x, 58, 256, 6)
        ctx.fillStyle = '#ffffff'
        ctx.fillText(String(i + 1).padStart(2, '0'), x + 16, 46)
    }
    const map = new T.CanvasTexture(canvas)
    map.colorSpace = T.SRGBColorSpace
    const signs = new T.Mesh(new T.PlaneGeometry(48, 1.5), new T.MeshLambertMaterial({ map }))
    signs.rotation.y = Math.PI
    signs.position.set(0, 4.55, 20.98)
    return signs
}

function treeline() {
    const canvas = document.createElement('canvas')
    canvas.width = 2048
    canvas.height = 256
    const ctx = canvas.getContext('2d')!
    const random = noise(248)
    function foliage(x: number, y: number, size: number, light: number) {
        for (let j = 0; j < size * 4; j++) {
            const angle = random() * Math.PI * 2
            const radius = random() * size
            const dy = Math.sin(angle) * radius
            const dx = Math.cos(angle) * radius
            ctx.fillStyle = `hsl(${80 + 34 * random()} 40% ${light - dy * .28 + random() * 15}%)`
            for (let k = 0; k < 8; k++) {
                ctx.fillRect(x + dx + random() * 12 - 8, y + dy + random() * 12 - 8, 4, 4)
            }
        }
    }
    ctx.fillStyle = '#203321'
    ctx.fillRect(0, 147, canvas.width, 109)
    for (let i = 0; i < 180; i++) foliage(random() * canvas.width, 128 + random() * 42, 37, 12)

    const trees = Array.from({ length: 98 }, () => ({
        x: random() * canvas.width, y: 60 + random() * 80, lean: random() * 22 - 11
    }))
    for (const { x, y, lean } of trees) {
        const fork = x + lean * .6
        const height = y + (256 - y) * .43
        const width = 1.4 + random() * 2.5
        ctx.fillStyle = `hsl(32 18% ${12 + random() * 12}%)`
        ctx.beginPath()
        ctx.moveTo(x - width, 256)
        ctx.lineTo(fork - width * .5, height)
        ctx.lineTo(fork - 18, height - 40)
        ctx.lineTo(fork, height - 5)
        ctx.lineTo(x + lean, y)
        ctx.lineTo(fork + 2, height - 8)
        ctx.lineTo(fork + 22, height - 32)
        ctx.lineTo(fork + width * .5, height)
        ctx.lineTo(x + width, 256)
        ctx.fill()
    }
    for (const { x, y, lean } of trees) foliage(x + lean, y, 34 + random() * 14, 25)
    for (let i = 0; i < 240; i++) foliage(random() * canvas.width, 207 + random() * 52, 17 + random() * 18, 16)
    const map = new T.CanvasTexture(canvas)
    map.colorSpace = T.SRGBColorSpace
    map.wrapS = T.RepeatWrapping
    map.repeat.x = 5
    return new T.Mesh(new T.CylinderGeometry(73, 73, 12, 96, 1, true).translate(0, 6, 0),
        new T.MeshLambertMaterial({ map, side: T.BackSide, alphaTest: .45 }))
}

function exitSign() {
    const canvas = document.createElement('canvas')
    canvas.width = 1024
    canvas.height = 128
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#16424a'
    ctx.fillRect(0, 0, 1024, 128)
    ctx.fillStyle = '#ffffff'
    ctx.fill(new Path2D('M827 52 H940 L910 20 H949 L994 64 L949 108 H910 L940 76 H827 Z'))
    const map = new T.CanvasTexture(canvas)
    map.colorSpace = T.SRGBColorSpace
    const sign = new T.Mesh(new T.PlaneGeometry(10, 1), new T.MeshLambertMaterial({ map }))
    sign.rotation.y = -Math.PI / 2
    sign.position.set(30.85, 3, 16)
    return sign
}

function trackExit() {
    const road = new T.PlaneGeometry(10, 1, 1, 40)
    const positions = road.attributes.position
    for (let i = 0; i < positions.count; i++) {
        const t = Math.floor(i / 2) / 40
        const angle = t * Math.PI / 2
        const radius = 26 + positions.getX(i)
        positions.setXYZ(i, 30 + radius * Math.sin(angle), 1.35 * t, 42 - radius * Math.cos(angle))
    }
    road.computeVertexNormals()
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 1024
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#65656b'
    ctx.fillRect(0, 0, 256, 1024)
    for (let i = 0; i < 32; i++) {
        ctx.fillStyle = i % 2 ? '#e23124' : '#fffefa'
        for (const x of [0, 239]) ctx.fillRect(x, 32 * i, 17, 32)
    }
    const map = new T.CanvasTexture(canvas)
    map.colorSpace = T.SRGBColorSpace
    map.anisotropy = 8
    return new T.Mesh(road, new T.MeshLambertMaterial({ map }))
}

export function createPaddock() {
    const group = new T.Group()
    const blocks: { matrix: T.Matrix4, color: T.Color }[] = []
    function block(color: number, x: number, y: number, z: number, w: number, h: number, d: number) {
        blocks.push({ matrix: new T.Matrix4().makeScale(w, h, d).setPosition(x, y, z), color: new T.Color(color) })
    }

    block(0x323946, 0, 4.55, 26, 48, 1.5, 10)
    block(0xc8cbd0, 0, 5.42, 25, 49, .24, 12)
    block(0x324755, 0, 6.85, 27, 48, 2.62, 8)
    block(0xe1e3e4, 0, 8.34, 26.5, 49, .36, 10)
    block(0x252b34, 0, 1.9, 30.8, 48, 3.8, .4)
    for (let x = -24; x <= 24; x += 2) {
        block(0x9aa4a9, x, 6.85, 22.93, .1, 2.62, .14)
        if (x % 6) continue
        block(0xa1a6ab, x, 1.9, 25.8, .36, 3.8, 9.6)
        if (x === 24 || x === 12 || x === -6) continue
        block(0x646e78, x + 3, 1.9, 21.62, 5.64, 3.8, .14)
        for (let y = .4; y < 3.8; y += .4) block(0x485059, x + 3, y, 21.53, 5.64, .04, .04)
    }

    function fence(side: number, start: number, end: number) {
        const middle = (start + end) / 2
        block(0xa6aaad, side * 31, .51, middle, .36, 1.02, end - start)
        for (let z = start + 1; z < end; z += 3) block(0x353e47, side * 31, 2, z, .09, 1.96, .09)
        for (const y of [1.35, 2, 2.85]) block(0x495461, side * 30.93, y, middle, .05, .04, end - start)
    }
    fence(-1, -30, 30)
    fence(1, -30, 11)
    fence(1, 21, 30)
    for (const side of [-1, 1]) {
        for (let z = -17; z <= 19; z += 9) {
            if (side === 1 && z >= 10) continue
            block(0xb9c2c8, side * 29, 4, z, .09, 8, .09)
            block(z === 1 ? 0x19c7c3 : 0x253446, side * 29, 6.1, z + .67, .04, 3.8, 1.24)
        }
    }
    for (const z of [11.15, 20.85]) block(0x293444, 31, 1.75, z, .28, 3.5, .28)
    for (let i = 2; i < 22; i++) {
        const angle = i * .055
        const matrix = new T.Matrix4().makeRotationY(-angle).scale(new T.Vector3(1.74, 1.15, .45))
        matrix.setPosition(30 + 32 * Math.sin(angle), .55 + .86 * angle, 42 - 32 * Math.cos(angle))
        blocks.push({ matrix, color: new T.Color(i % 2 ? 0xfffafa : 0xc93629) })
    }
    block(0x637e44, 0, -.13, 0, 150, .2, 150)
    block(0xbec4c6, 0, .65, -28, 62, 1.3, .45)
    for (let i = 0; i < 12; i++) {
        block(i % 3 ? 0x415666 : 0x86a4af, 1, 1.6 + i * .45, -32 - i * .9, 49, .45, .9)
    }
    for (let x = -23; x < 25; x += 6) block(0x4a5560, x, 4.85, -44, .3, 9.7, .3)
    block(0xe4e7ed, 1, 9.9, -39, 51, .4, 13)
    const buildings = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshLambertMaterial(), blocks.length)
    blocks.forEach(({ matrix, color }, i) => {
        buildings.setMatrixAt(i, matrix)
        buildings.setColorAt(i, color)
    })

    group.add(asphalt(), buildings, garageNumbers(), treeline(), exitSign(), trackExit())
    return group
}
