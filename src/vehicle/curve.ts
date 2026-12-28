import type { Curve } from './profile'

export function prepareCurve(points: Curve) {
    const end = points.length - 1
    const slopes = points.slice(0, end).map(([x, y], i) => (points[i + 1][1] - y) / (points[i + 1][0] - x))

    return (input: number) => {
        if (input <= points[0][0]) return points[0][1]
        if (input >= points[end][0]) return points[end][1]
        let low = 0
        let high = end
        while (high - low > 1) {
            const i = (low + high) >>> 1
            if (input < points[i][0]) high = i
            else low = i
        }
        return points[low][1] + (input - points[low][0]) * slopes[low]
    }
}
