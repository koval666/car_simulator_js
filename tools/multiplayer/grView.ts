import { dt } from '../../src/simulation/clock'
import { coupe } from '../../src/vehicle/coupe'
import { snapshotMs } from './grDetect'
import type { runGrScenario } from './grRun'

type Frames = ReturnType<typeof runGrScenario>['frames']
export const colors = ['#c3ff56', '#65d7fc', '#ffa575']

export function createPhaseOptions() {
    const stepMs = dt * 1000
    const selected = Math.round(12 / stepMs)
    return Array.from({ length: snapshotMs / stepMs }, (_, index) => {
        const value = String(index * stepMs)
        return new Option(value.replace('.', ','), value, index === selected, index === selected)
    })
}

export function time(ms: number | null) {
    return ms === null ? '—' : ms.toFixed(1).replace(/\.0$/, '').replace('.', ',') + ' мс'
}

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

export function drawTrace(canvas: HTMLCanvasElement,
    values: number[],
    index: number,
    peak = Math.max(1, ...values),
    color = '#ffac75') {

    const { ctx, width, height } = surface(canvas)
    const dx = (width - 1) / (values.length - 1)
    ctx.fillStyle = color
    values.forEach((value, step) => {
        if (value > 0) ctx.fillRect(step * dx, height, Math.max(1, dx), -Math.max(2, value / peak * height))
    })
    ctx.fillStyle = 'white'
    ctx.fillRect(index * dx, 0, 1, height)
}

type Car = Frames[number]['cars'][number]
type Pose = Pick<Car, 'x' | 'z' | 'yaw'>
export type RivalPlayback = {
    car: number
    steps: ReadonlySet<number>
    smoothing?: {
        source: Frames
        limit: (own: Pose, raw: Pose, visible: Pose) => Pose
    }
}

export function sampleGrFrame(frames: Frames, cursor: number, rival?: RivalPlayback) {
    const step = Math.floor(cursor)
    const frame = frames[step]
    const t = cursor - step
    if (!t) return frame

    const next = frames[step + 1]
    const mix = (a: number, b: number) => a + (b - a) * t
    function interpolate(record: Frames, i: number) {
        const car = record[step].cars[i]
        if (rival?.car === i && rival.steps.has(step + 1)) return car

        const target = record[step + 1].cars[i]
        const turn = target.yaw - car.yaw
        return {
            x: mix(car.x, target.x),
            z: mix(car.z, target.z),
            yaw: car.yaw + Math.atan2(Math.sin(turn), Math.cos(turn)) * t,
            speed: mix(car.speed, target.speed),
        }
    }

    const cars = frame.cars.map((_, i) => interpolate(frames, i))
    if (rival?.smoothing) {
        const { car, smoothing } = rival
        const raw = interpolate(smoothing.source, car)
        const pose = smoothing.limit(cars[1 - car], raw, cars[car])
        cars[car] = { ...cars[car], ...pose }
    }
    return { ms: mix(frame.ms, next.ms), cars, contacts: frame.contacts }
}

export function sampleGrShake(frames: Frames, rival: RivalPlayback, ghostFlags: boolean[][]) {
    const stepsPerSecond = 1000 / (frames[1].ms - frames[0].ms)
    const last = Math.floor((frames.length - 1) * 60 / stepsPerSecond)
    const shake = new Array<number>(last + 1).fill(0)
    let previous: { x: number, z: number } | undefined
    let older: typeof previous
    for (let i = 0; i <= last; i++) {
        const cursor = i * stepsPerSecond / 60
        if (ghostFlags[Math.floor(cursor)].some(Boolean)) {
            previous = older = undefined
            continue
        }

        const [a, b] = sampleGrFrame(frames, cursor, rival).cars
        const point = { x: b.x - a.x, z: b.z - a.z }
        if (older && previous) {
            shake[i - 1] = Math.hypot(point.x - 2 * previous.x + older.x, point.z - 2 * previous.z + older.z)
        }
        older = previous
        previous = point
    }
    return shake
}

function cameraTargets(frames: Frames, cursor: number) {
    const last = frames.length - 1
    const radius = Math.round(50 / (frames[1].ms - frames[0].ms))
    const step = Math.floor(cursor)
    const t = cursor - step
    const targets = frames[step].cars.map(() => ({ x: 0, z: 0 }))
    const count = 2 * radius + 1
    for (let i = step - radius; i <= step + radius; i++) {
        const a = frames[Math.max(0, Math.min(last, i))].cars
        const b = frames[Math.max(0, Math.min(last, i + 1))].cars
        for (let j = 0; j < targets.length; j++) {
            targets[j].x += (a[j].x + (b[j].x - a[j].x) * t) / count
            targets[j].z += (a[j].z + (b[j].z - a[j].z) * t) / count
        }
    }
    return targets
}

export function drawScene(canvas: HTMLCanvasElement,
    frames: Frames,
    cursor: number,
    reference?: Frames,
    ghosts?: readonly boolean[],
    camera?: Frames,
    rival?: RivalPlayback,
    appearance?: readonly { opacity: number, trailStart: number }[]) {

    const { ctx, width, height } = surface(canvas)
    const frame = sampleGrFrame(frames, cursor, rival)
    const { cars, contacts } = frame
    const target = reference && sampleGrFrame(reference, cursor)
    const targets = camera ? cameraTargets(camera, cursor) : cars
    const xs = targets.map(car => car.x)
    const zs = targets.map(car => car.z)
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
        const style = dashed ? undefined : appearance?.[carIndex]
        if (style?.opacity === 0) return
        ctx.beginPath()
        ctx.strokeStyle = colors[carIndex]
        ctx.globalAlpha = dashed ? .6 : .95 * (style?.opacity ?? 1)
        ctx.lineWidth = (dashed ? 1.5 : 2) / scale
        ctx.setLineDash(dashed ? [5 / scale, 5 / scale] : [])
        const gaps = !dashed && rival?.car === carIndex ? rival.steps : undefined
        for (let i = style?.trailStart ?? 0; i <= cursor; i += gaps ? 1 : 2) {
            const car = record[i].cars[carIndex]
            if (gaps?.has(i)) ctx.moveTo(-car.z, car.x)
            else ctx.lineTo(-car.z, car.x)
        }
        const last = dashed ? target!.cars[carIndex] : cars[carIndex]
        ctx.lineTo(-last.z, last.x)
        ctx.stroke()
        ctx.globalAlpha = 1
    }
    cars.forEach((_, i) => {
        if (reference && target) {
            path(reference, i, true)
            const car = target.cars[i]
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
        const opacity = appearance?.[i]?.opacity ?? 1
        if (!opacity) return
        ctx.save()
        ctx.globalAlpha = ghosts?.[i] ? .33 * opacity : opacity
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
    return frame
}
