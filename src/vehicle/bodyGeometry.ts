import { staticHubGeometry } from './kinematics'
import { verticalRate, type AxleProfile, type VehicleProfile } from './profile'

export const gravity = 9.81

function axleGeometry(axle: AxleProfile, load: number) {
    const { tire } = axle
    const rate = verticalRate(tire, tire.coldPressure)
    const { shoulderGap, hubHeight } = staticHubGeometry(axle, load, rate)
    const rightHubHeight = axle.kinematics?.camberOffset ? staticHubGeometry(axle, load, rate, true).hubHeight : hubHeight
    return { load, shoulderGap, hubHeight, rightHubHeight }
}

function calculateGeometry({ body, front, rear }: VehicleProfile) {
    const frontAxle = axleGeometry(front, body.frontWeightShare * body.mass * gravity / 2)
    const rearAxle = axleGeometry(rear, (1 - body.frontWeightShare) * body.mass * gravity / 2)
    const hubs = [
        [-front.track / 2, frontAxle.hubHeight, -body.wheelbase / 2],
        [front.track / 2, frontAxle.rightHubHeight, -body.wheelbase / 2],
        [-rear.track / 2, rearAxle.hubHeight, body.wheelbase / 2],
        [rear.track / 2, rearAxle.rightHubHeight, body.wheelbase / 2]
    ] as const
    const massCenter = [
        0, body.massCenterHeight, body.wheelbase * (.5 - body.frontWeightShare)
    ] as const
    const sprungMass = body.mass - 2 * (front.wheelMass + rear.wheelMass)
    const wheelMasses = [front.wheelMass, front.wheelMass, rear.wheelMass, rear.wheelMass]
    const sprungCenter = massCenter.map((value, axis) =>
        (value * body.mass - hubs.reduce((sum, hub, i) => sum + hub[axis] * wheelMasses[i], 0)) / sprungMass
    )
    const boxOffset = body.length / 2 - body.wheelbase / 2 - body.frontOverhang - sprungCenter[2]
    const massOffset = massCenter[2] - sprungCenter[2]
    const yawInertia = body.sprungInertia[1] + sprungMass * massOffset ** 2
        + hubs.reduce((sum, [x, , z], i) => sum + wheelMasses[i] * (x ** 2 + (z - massCenter[2]) ** 2), 0)
    return { frontAxle, rearAxle, hubs, massCenter, sprungCenter, sprungMass, boxOffset, massOffset, yawInertia }
}

const cache = new WeakMap<VehicleProfile, ReturnType<typeof calculateGeometry>>()

export function bodyGeometry(profile: VehicleProfile) {
    let geometry = cache.get(profile)
    if (!geometry) {
        geometry = calculateGeometry(profile)
        cache.set(profile, geometry)
    }
    return geometry
}
