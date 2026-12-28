import { gr86 } from './gr86'
import { prepareCurve } from './curve'
import { createHubPose, sampleHub } from './kinematics'
import { validateVehicleProfile, type AxleProfile, type TireProfile, type VehicleProfile } from './profile'

declare const __VEHICLE_PROFILE__: VehicleProfile | null

export const vehicleProfile = typeof __VEHICLE_PROFILE__ === 'undefined' ? gr86 : __VEHICLE_PROFILE__ ?? gr86
validateVehicleProfile(vehicleProfile)

const { body, steering, front, rear } = vehicleProfile
export const gravity = 9.81
export const steeringLock = steering.lock
export const { mountHeight, sprungInertia } = body
export const sprungMass = body.mass - 2 * (front.wheelMass + rear.wheelMass)

export function staticLoad(front: boolean) {
    const fraction = front ? body.frontWeightShare : 1 - body.frontWeightShare
    return fraction * body.mass * gravity / 2
}

export function verticalRate(tire: TireProfile, pressure: number) {
    if (!(pressure > 0)) throw new Error('Давление в шине должно быть положительным')
    const model = tire.compound
    if (!model) return tire.rate
    const rate = tire.rate + model.pressureRate * (pressure - model.referencePressure)
    if (!(rate > 0)) throw new Error('При выбранном давлении вертикальная жёсткость шины неположительна')
    return rate
}

function staticHubHeight(axle: AxleProfile, load: number, gap: number) {
    const { tire, kinematics } = axle
    const rate = verticalRate(tire, tire.coldPressure)
    if (!kinematics) return tire.radius - load / rate - gap / 2

    const hub = createHubPose()
    sampleHub(hub, kinematics, axle.bump, axle.droop, 0, 0, false)
    const c = Math.cos(hub.camber), s = Math.sin(hub.camber)
    let lower = 0, upper = Math.hypot(tire.radius, tire.halfPatchWidth)
    for (let i = 0; i < 48; i++) {
        const height = (lower + upper) / 2
        let compression = 0
        for (const radius of [tire.radius, tire.radius - gap]) {
            const center = radius * c - height
            const edge = s * tire.halfPatchWidth
            compression += (Math.max(0, center - edge) + 2 * Math.max(0, center) + Math.max(0, center + edge)) / 8
        }
        if (compression * rate > load) lower = height
        else upper = height
    }
    return (lower + upper) / 2
}

function prepareAxle(axle: AxleProfile, load: number) {
    const { tire, wheelMass } = axle
    const shoulderGap = tire.radius - Math.sqrt(tire.radius ** 2 - tire.halfPatchLength ** 2)
    const hubHeight = staticHubHeight(axle, load, shoulderGap)
    const compound = tire.compound && {
        ...tire.compound,
        temperatureGrip: prepareCurve(tire.compound.temperature),
        wearGrip: prepareCurve(tire.compound.wear),
        limitSlip: Math.tan(tire.compound.limitAngle)
    }
    const preload = load - wheelMass * gravity
    return {
        ...axle, hubHeight, shoulderGap, preload, compound,
        springRate: axle.spring.rate - preload * axle.leverageGain
    }
}

const frontAxle = prepareAxle(front, staticLoad(true))
const rearAxle = prepareAxle(rear, staticLoad(false))
export const wheelAxles = [frontAxle, frontAxle, rearAxle, rearAxle] as const
export const coupe = Object.freeze({
    ...body,
    frontTrack: front.track,
    rearTrack: rear.track,
    caster: steering.caster,
    steeringTorqueShare: steering.torqueShare,
    tireWidth: front.tire.width,
    radius: front.tire.radius,
    wheelMass: (front.wheelMass + rear.wheelMass) / 2,
    tireRate: front.tire.rate,
    tireDamping: front.tire.damping,
    rollingResistance: front.tire.rollingResistance,
    dragArea: vehicleProfile.dragArea,
    bump: front.bump,
    droop: front.droop,
    front: frontAxle,
    rear: rearAxle
})
export const { halfPatchLength, halfPatchWidth } = front.tire
export const { shoulderGap } = frontAxle

export const hubs = [
    [-front.track / 2, frontAxle.hubHeight, -body.wheelbase / 2],
    [front.track / 2, frontAxle.hubHeight, -body.wheelbase / 2],
    [-rear.track / 2, rearAxle.hubHeight, body.wheelbase / 2],
    [rear.track / 2, rearAxle.hubHeight, body.wheelbase / 2]
] as const

export const massCenter = [
    0, body.massCenterHeight, body.wheelbase * (0.5 - body.frontWeightShare)
] as const

export const sprungCenter = massCenter.map((value, axis) =>
    (value * body.mass - hubs.reduce((sum, hub, i) => sum + hub[axis] * wheelAxles[i].wheelMass, 0)) / sprungMass
)
