import type { Dynamics } from './dynamics'

export const startX = -27
export const brakeX = 24
export const laneEdge = 42
export const halfWidth = 1.2
export const edgeRamp = .25
const firstX = -21
const spacing = 3.2

function lane(name: string,
    z: number,
    heightsMm: number[],
    ramp: number,
    placement: 'both' | 'alternating' | 'left',
    curb = false,
    skew = 0) {
    const halfTop = curb ? .12 : 0
    const scale = Math.hypot(1, skew)
    const radius = (halfTop + ramp) * scale
    const obstacles = heightsMm.map((heightMm, index) => {
        let side = 0
        if (placement === 'left') side = -1
        if (placement === 'alternating') side = index % 2 ? 1 : -1
        return {
            x: firstX + index * spacing,
            z: z + side * halfWidth / 2,
            height: heightMm / 1000,
            skew: index % 2 ? -skew : skew,
            halfWidth: side ? halfWidth / 2 : halfWidth
        }
    })
    const last = obstacles[obstacles.length - 1]
    const beginX = firstX - radius - Math.abs(skew) * obstacles[0].halfWidth
    const endX = last.x + radius + Math.abs(skew) * last.halfWidth
    const labels = heightsMm.length === 1 ? [heightsMm[0] + ' мм']
        : [heightsMm[0] + '–' + heightsMm.at(-1) + ' мм', 'шаг ' + spacing.toLocaleString('ru') + ' м']
    return { name: [name, ...labels].join(' · '), labels, curb, z,
        halfTop: halfTop * scale, ramp: ramp * scale, radius, obstacles, beginX, endX }
}

const bumps = [20, 30, 40, 50, 60, 70, 80, 90, 100]
const curbs = [30, 40, 50, 60, 70, 80, 90, 100]

export const lanes = [
    lane('Кочка', 43.4, [32], .9, 'both'),
    lane('Серия', 46, bumps, .9, 'both'),
    lane('Слева и справа', 48.6, bumps, .9, 'alternating'),
    lane('Поребрик прямо', 51.8, curbs, .6, 'both', true),
    lane('Поребрик ±30°', 54.4, curbs, .5, 'both', true, Math.tan(Math.PI / 6)),
    lane('Поребрик слева', 57, curbs, .5, 'left', true)
]

export function startLane(car: Dynamics, index: number, speedKmh: number) {
    car.startRolling(startX, lanes[index].z, -Math.PI / 2, speedKmh / 3.6)
}
