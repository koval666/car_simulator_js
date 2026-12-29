import { selectedVehicle, selectVehicle } from './catalog'
import { prepareCurve } from './curve'
import { bodyGeometry, gravity } from './bodyGeometry'
import { bodyModelOffset, kPaPerPsi, validateVehicleProfile, verticalRate, type AxleProfile, type VehicleProfile } from './profile'

export { verticalRate, gravity }

function prepareAxle(axle: AxleProfile, { load, shoulderGap, hubHeight }: ReturnType<typeof bodyGeometry>['frontAxle']) {
    const { tire, wheelMass } = axle
    const compound = tire.compound && {
        ...tire.compound,
        rollingPressureGain: tire.compound.pressureRolling * kPaPerPsi,
        rollingPerOmegaSquared: tire.compound.rollingSpeed * tire.radius ** 2,
        temperatureGrip: prepareCurve(tire.compound.temperature),
        wearGrip: prepareCurve(tire.compound.wear),
        limitSlip: Math.tan(tire.compound.limitAngle)
    }
    const preload = load - wheelMass * gravity
    return {
        ...axle, hubHeight, shoulderGap, preload, compound,
        ...(axle.springForceDelta && { springForceDeltaAt: prepareCurve(axle.springForceDelta) }),
        springRate: axle.spring.rate - preload * axle.leverageGain
    }
}

export function prepareVehicleContext(vehicleProfile: VehicleProfile) {
    validateVehicleProfile(vehicleProfile)

    const { body, steering, front, rear } = vehicleProfile
    const geometry = bodyGeometry(vehicleProfile)
    const { hubs, massCenter, sprungCenter, sprungMass } = geometry
    const steeringLock = steering.lock
    const { mountHeight, sprungInertia, sprungInertiaYZ = 0 } = body
    const bodyPitch = body.pose?.pitch ?? 0
    const bodyOffset = bodyModelOffset(body)

    const frontAxle = prepareAxle(front, geometry.frontAxle)
    const rearAxle = prepareAxle(rear, geometry.rearAxle)
    const wheelAxles = [frontAxle, frontAxle, rearAxle, rearAxle] as const
    const coupe = Object.freeze({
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
    const { halfPatchLength, halfPatchWidth } = front.tire
    const { shoulderGap } = frontAxle

    return {
        vehicleProfile, geometry, hubs, massCenter, sprungCenter, sprungMass, steeringLock,
        mountHeight, sprungInertia, sprungInertiaYZ, bodyPitch, bodyOffset, wheelAxles, coupe,
        halfPatchLength, halfPatchWidth, shoulderGap
    }
}

const initial = prepareVehicleContext(selectedVehicle)
let geometry = initial.geometry
export let {
    vehicleProfile, hubs, massCenter, sprungCenter, sprungMass, steeringLock,
    mountHeight, sprungInertia, sprungInertiaYZ, bodyPitch, bodyOffset, wheelAxles, coupe,
    halfPatchLength, halfPatchWidth, shoulderGap
} = initial

export function activateVehicle(context: ReturnType<typeof prepareVehicleContext>) {
    ({
        vehicleProfile, geometry, hubs, massCenter, sprungCenter, sprungMass, steeringLock,
        mountHeight, sprungInertia, sprungInertiaYZ, bodyPitch, bodyOffset, wheelAxles, coupe,
        halfPatchLength, halfPatchWidth, shoulderGap
    } = context)
    selectVehicle(vehicleProfile)
}

export function staticLoad(front: boolean) {
    return front ? geometry.frontAxle.load : geometry.rearAxle.load
}
