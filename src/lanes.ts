import type { Dynamics } from './dynamics'

export const startX = -27
export const brakeX = 24
export const laneEdge = 42
export const halfWidth = 1.2
const firstX = -21
const spacing = 4

function lane(name: string,
    z: number,
    heightMm: number,
    ramp: number,
    sides: number[],
    curb = false,
    skew = 0) {
    const halfTop = curb ? .12 : 0
    const scale = Math.hypot(1, skew)
    const radius = (halfTop + ramp) * scale
    const obstacles = sides.map((side, index) => ({
        x: firstX + index * spacing,
        z: z + side * halfWidth / 2,
        halfWidth: side ? halfWidth / 2 : halfWidth
    }))
    const last = obstacles[obstacles.length - 1]
    const beginX = firstX - radius - Math.abs(skew) * obstacles[0].halfWidth
    const endX = last.x + radius + Math.abs(skew) * last.halfWidth
    const labels = [heightMm + ' мм']
    if (sides.length > 1) labels.push('шаг ' + spacing + ' м')
    return { name: [name, ...labels].join(' · '), labels, curb, z, height: heightMm / 1000,
        halfTop: halfTop * scale, ramp: ramp * scale, radius, skew, obstacles, beginX, endX }
}

export const lanes = [
    lane('Кочка', 43.4, 32, .9, [0]),
    lane('Серия', 46, 32, .9, [0, 0, 0, 0]),
    lane('Слева и справа', 48.6, 32, .9, [-1, 1, -1, 1]),
    lane('Поребрик прямо', 51.8, 35, .35, [0], true),
    lane('Поребрик 30°', 54.4, 35, .35, [0], true, Math.tan(Math.PI / 6)),
    lane('Поребрик слева', 57, 60, .22, [-1], true)
]

export function startLane(car: Dynamics, index: number, speedKmh: number) {
    car.startRolling(startX, lanes[index].z, -Math.PI / 2, speedKmh / 3.6)
}
