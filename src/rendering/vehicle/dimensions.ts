import { coupe } from '../../vehicle/coupe'
import { vehicles } from '../../vehicle/catalog'

const gr86 = vehicles[0]
const reference = gr86.body
export function vehicleScale() {
    return {
        span: Math.hypot(coupe.length, coupe.width) / Math.hypot(reference.length, reference.width),
        height: coupe.height / reference.height,
        tire: coupe.rear.tire.radius / gr86.rear.tire.radius
    }
}

export function shadowScale(body: typeof reference = coupe) {
    return [body.width / reference.width, 1, body.length / reference.length] as const
}

export const shadowWidth = 3.25
export const shadowLength = 6
