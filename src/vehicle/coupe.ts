export const gravity = 9.81
export const steeringLock = 450
export const mountHeight = 0.60
export const coupe = Object.freeze({
    length: 4.265,
    width: 1.775,
    height: 1.31,
    wheelbase: 2.575,
    frontOverhang: 0.86,
    frontTrack: 1.52,
    rearTrack: 1.55,
    caster: (5 + 55 / 60) * Math.PI / 180,
    steeringTorqueShare: .446,
    tireWidth: 0.215,
    radius: 0.3146,
    frontWeightShare: 0.53,
    estimatedMassCenterHeight: 0.52,
    mass: 1276,
    wheelMass: 40,
    tireRate: 220000,
    tireDamping: 240,
    rollingResistance: 0.012,
    dragArea: 0.56,
    bump: 0.08,
    droop: 0.09,
    front: Object.freeze({ rate: 32000, damping: 2600 }),
    rear: Object.freeze({ rate: 30000, damping: 2400 })
})

export const sprungMass = coupe.mass - 4 * coupe.wheelMass
export const sprungInertia = [1750, 1900, 440] as const

export function staticLoad(front: boolean) {
    const fraction = front ? coupe.frontWeightShare : 1 - coupe.frontWeightShare
    return fraction * coupe.mass * gravity / 2
}

export const halfPatchLength = .055
export const halfPatchWidth = .08
export const shoulderGap = coupe.radius - Math.sqrt(coupe.radius ** 2 - halfPatchLength ** 2)
const frontHeight = coupe.radius - staticLoad(true) / coupe.tireRate - shoulderGap / 2
const rearHeight = coupe.radius - staticLoad(false) / coupe.tireRate - shoulderGap / 2
export const hubs = [
    [-coupe.frontTrack / 2, frontHeight, -coupe.wheelbase / 2],
    [coupe.frontTrack / 2, frontHeight, -coupe.wheelbase / 2],
    [-coupe.rearTrack / 2, rearHeight, coupe.wheelbase / 2],
    [coupe.rearTrack / 2, rearHeight, coupe.wheelbase / 2]
] as const

export const massCenter = [
    0, coupe.estimatedMassCenterHeight, coupe.wheelbase * (0.5 - coupe.frontWeightShare)
] as const

export const sprungCenter = massCenter.map((value, axis) =>
    (value * coupe.mass - hubs.reduce((sum, hub) => sum + hub[axis] * coupe.wheelMass, 0)) / sprungMass
)
