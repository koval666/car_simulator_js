import { coupe } from '../../vehicle/coupe'
import { vehicles } from '../../vehicle/catalog'

const gr86 = vehicles[0]
const reference = gr86.body
export const vehicleScale = {
    span: Math.hypot(coupe.length, coupe.width) / Math.hypot(reference.length, reference.width),
    height: coupe.height / reference.height,
    tire: coupe.rear.tire.radius / gr86.rear.tire.radius
}

export const shadowWidth = 3.25 * (coupe.width / reference.width)
export const shadowLength = 6 * (coupe.length / reference.length)
