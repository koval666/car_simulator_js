import { CAR_LENGTH, CAR_WIDTH } from './contact.js'

const paint = ['#c3ff56', '#65d7fc']

export function cameraFor(frames, driver) {
    const poses = [...frames[0].reference, ...frames.flatMap(frame => frame[driver])]
    const xs = poses.map(car => car.x)
    const ys = poses.map(car => car.y)
    const left = Math.min(...xs)
    const right = Math.max(...xs)
    const top = Math.min(...ys)
    const bottom = Math.max(...ys)
    return {
        x: (left + right) / 2,
        y: (top + bottom) / 2,
        width: Math.max(18, right - left + 8, (bottom - top + 5) * 2.65)
    }
}

function road(ctx, camera) {
    const start = camera.x - camera.width / 2
    const end = start + camera.width
    ctx.fillStyle = '#262f37'
    ctx.fillRect(start, -4.1, camera.width, 8.2)
    ctx.fillStyle = '#303a44'
    for (const y of [-2.6, -1.25, 1.25, 2.6]) ctx.fillRect(start, y - 0.14, camera.width, 0.28)
    for (let i = Math.floor(start / 2); i <= end / 2; i++) {
        ctx.fillStyle = i % 2 ? '#c76150' : '#e4e5d9'
        ctx.fillRect(i * 2, -4.45, 2, 0.32)
        ctx.fillRect(i * 2, 4.13, 2, 0.32)
        if (i % 2 === 0) {
            ctx.fillStyle = '#859099'
            ctx.fillRect(i * 2, -0.04, 1.8, 0.08)
        }
    }
}

function carBody(ctx, id) {
    const color = paint[id]
    ctx.fillStyle = '#0d151c'
    for (const x of [-1.62, 0.96]) {
        for (const y of [-0.91, 0.66]) ctx.fillRect(x, y, 0.66, 0.25)
    }
    ctx.beginPath()
    ctx.roundRect(-CAR_LENGTH / 2, -CAR_WIDTH / 2 + 0.05, CAR_LENGTH, CAR_WIDTH - 0.1, [0.23, 0.45, 0.45, 0.23])
    ctx.fillStyle = color
    ctx.fill()
    ctx.lineWidth = 0.055
    ctx.strokeStyle = '#10151c'
    ctx.stroke()
    ctx.fillStyle = '#15232d'
    ctx.beginPath()
    ctx.moveTo(-1.55, -0.53)
    ctx.lineTo(-0.62, -0.75)
    ctx.lineTo(0.53, -0.72)
    ctx.quadraticCurveTo(1.41, 0, 0.53, 0.72)
    ctx.lineTo(-0.62, 0.75)
    ctx.lineTo(-1.55, 0.53)
    ctx.closePath()
    ctx.fill()
    ctx.fillStyle = color
    ctx.fillRect(-0.83, -0.53, 1.09, 1.06)
    ctx.fillStyle = '#122028'
    ctx.fillRect(1.14, -0.12, 0.95, 0.24)
    ctx.fillRect(-2.09, -0.7, 0.12, 1.4)
    for (const y of [-0.64, 0.32]) {
        ctx.fillStyle = '#fff'
        ctx.fillRect(1.87, y, 0.19, 0.32)
        ctx.fillStyle = '#ff533e'
        ctx.fillRect(-2.18, y, 0.12, 0.32)
    }
    ctx.fillStyle = '#13222c'
    ctx.font = 'bold 0.74px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(id === 0 ? 'A' : 'B', -0.28, 0.26)
}

export function drawTrack(canvas, camera, cars, reference, driver) {
    const width = Math.round(canvas.clientWidth * devicePixelRatio)
    if (width === 0) return
    if (canvas.width !== width || canvas.height !== Math.round(width / 2.65)) {
        canvas.width = width
        canvas.height = Math.round(width / 2.65)
    }
    const ctx = canvas.getContext('2d')
    ctx.resetTransform()
    ctx.fillStyle = '#172e2b'
    ctx.fillRect(0, 0, width, canvas.height)
    const scale = width / camera.width
    ctx.translate(width / 2, canvas.height / 2)
    ctx.scale(scale, scale)
    ctx.translate(-camera.x, -camera.y)
    road(ctx, camera)
    for (const id of [1 - driver, driver]) {
        const car = cars[id]
        ctx.save()
        ctx.translate(car.x, car.y)
        ctx.rotate(car.angle)
        ctx.globalAlpha = id === driver ? 1 : 0.78
        carBody(ctx, id)
        ctx.restore()
    }
    ctx.save()
    ctx.strokeStyle = '#ffffffdb'
    ctx.lineWidth = Math.max(0.045, devicePixelRatio / scale)
    ctx.setLineDash([0.19, 0.14])
    for (const car of reference) {
        ctx.strokeRect(car.x - CAR_LENGTH / 2, car.y - CAR_WIDTH / 2, CAR_LENGTH, CAR_WIDTH)
    }
    ctx.restore()
}
