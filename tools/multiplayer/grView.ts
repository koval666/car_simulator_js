import { coupe } from '../../src/vehicle/coupe'
import type { runGrScenario } from './grRun'

type Frames = ReturnType<typeof runGrScenario>['frames']
export const colors = ['#c3ff56', '#65d7fc', '#ffa575']

function surface(canvas: HTMLCanvasElement) {
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    const ratio = devicePixelRatio
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    const ctx = canvas.getContext('2d')!
    ctx.scale(ratio, ratio)
    return { ctx, width, height }
}

export function drawTrace(canvas: HTMLCanvasElement, impulses: number[], index: number) {
    const { ctx, width, height } = surface(canvas)
    const peak = Math.max(1, ...impulses)
    const dx = (width - 1) / (impulses.length - 1)
    ctx.fillStyle = '#ffac75'
    impulses.forEach((impulse, step) => {
        if (impulse > 0) ctx.fillRect(step * dx, height, Math.max(1, dx), -Math.max(2, impulse / peak * height))
    })
    ctx.fillStyle = 'white'
    ctx.fillRect(index * dx, 0, 1, height)
}

export function drawScene(canvas: HTMLCanvasElement,
    frames: Frames,
    index: number,
    reference?: Frames,
    ghosts?: readonly boolean[]) {
    const { ctx, width, height } = surface(canvas)
    const { cars, contacts } = frames[index]
    const xs = cars.map(car => car.x)
    const zs = cars.map(car => car.z)
    const x = (Math.max(...xs) + Math.min(...xs)) / 2
    const z = (Math.max(...zs) + Math.min(...zs)) / 2
    const scale = Math.min(width / Math.max(16, Math.max(...zs) - Math.min(...zs) + 7),
        height / (Math.max(...xs) - Math.min(...xs) + 8))
    ctx.translate(width / 2 + z * scale, height / 2 - x * scale)
    ctx.scale(scale, scale)
    ctx.strokeStyle = '#24313c'
    ctx.lineWidth = 1 / scale
    ctx.beginPath()
    for (let i = Math.floor(-z - width / scale / 2); i <= -z + width / scale / 2; i++) {
        ctx.moveTo(i, x - height / scale)
        ctx.lineTo(i, x + height / scale)
    }
    for (let i = Math.floor(x - height / scale / 2); i <= x + height / scale / 2; i++) {
        ctx.moveTo(-z - width / scale, i)
        ctx.lineTo(-z + width / scale, i)
    }
    ctx.stroke()

    function path(record: Frames, carIndex: number, dashed: boolean) {
        ctx.beginPath()
        ctx.strokeStyle = colors[carIndex]
        ctx.globalAlpha = dashed ? .6 : .95
        ctx.lineWidth = (dashed ? 1.5 : 2) / scale
        ctx.setLineDash(dashed ? [5 / scale, 5 / scale] : [])
        for (let i = 0; i <= index; i += 2) {
            const car = record[i].cars[carIndex]
            ctx.lineTo(-car.z, car.x)
        }
        ctx.stroke()
        ctx.globalAlpha = 1
    }
    cars.forEach((_, i) => {
        if (reference) {
            path(reference, i, true)
            const car = reference[index].cars[i]
            ctx.save()
            ctx.translate(-car.z, car.x)
            ctx.rotate(-car.yaw)
            ctx.globalAlpha = .6
            ctx.strokeRect(-coupe.length / 2, -coupe.width / 2, coupe.length, coupe.width)
            ctx.restore()
        }
        path(frames, i, false)
    })
    cars.forEach((car, i) => {
        ctx.save()
        if (ghosts?.[i]) ctx.globalAlpha = .33
        ctx.translate(-car.z, car.x)
        ctx.rotate(-car.yaw)
        ctx.fillStyle = colors[i]
        ctx.beginPath()
        ctx.roundRect(-coupe.length / 2, -coupe.width / 2, coupe.length, coupe.width, .16)
        ctx.fill()
        ctx.fillStyle = '#17242e'
        ctx.fillRect(-1.48, -.69, .56, 1.38)
        ctx.fillRect(.42, -.69, .66, 1.38)
        ctx.fillStyle = 'white'
        ctx.fillRect(1.96, -.75, .15, .4)
        ctx.fillRect(1.96, .35, .15, .4)
        ctx.fillStyle = '#10161e'
        ctx.textAlign = 'center'
        ctx.font = 'bold 0.76px sans-serif'
        ctx.fillText('ABC'[i], -.24, .27)
        ctx.restore()
    })
    for (const contact of contacts) {
        ctx.beginPath()
        ctx.fillStyle = '#ff5544'
        ctx.arc(-contact.z, contact.x, 5 / scale, 0, 2 * Math.PI)
        ctx.fill()
    }
}
