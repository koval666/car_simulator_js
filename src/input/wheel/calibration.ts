import { steeringLock } from '../../vehicle/coupe'
import type { Binding } from './wheelProfile'

export function calibrated(raw: number, axis: Binding, steering: boolean) {
    const { start, center, end, inverted, dead, range } = axis
    const direction = Math.sign(end - start)
    const span = Math.abs(end - start)
    if (!(span > .001 && dead >= 0 && dead <= 50)) return

    const zone = dead / 100
    const limit = (v: number) => Math.max(0, Math.min(1, (v - zone) / (1 - zone)))
    if (!steering) {
        const travel = (raw - start) / (end - start)
        return limit(inverted ? 1 - travel : travel)
    }

    const left = (center - start) * direction
    const right = (end - center) * direction
    if (!(left > .001 && right > .001 && range >= 90 && range <= 2520)) return
    const delta = (center - raw) * direction
    const fraction = Math.abs(delta) / (delta > 0 ? left : right)
    const angle = limit(fraction) * range / 2
    return (inverted ? -1 : 1) * Math.sign(delta) * Math.min(1, angle / steeringLock)
}
