export const coupe = Object.freeze({
    length: 4.265,
    width: 1.775,
    height: 1.31,
    wheelbase: 2.575,
    frontOverhang: 0.86,
    frontTrack: 1.52,
    rearTrack: 1.55,
    tireWidth: 0.215,
    frontWeightShare: 0.53,
    estimatedHubHeight: 0.30,
    estimatedMassCenterHeight: 0.52
})

export const hubs = [
    [-coupe.frontTrack / 2, coupe.estimatedHubHeight, -coupe.wheelbase / 2],
    [coupe.frontTrack / 2, coupe.estimatedHubHeight, -coupe.wheelbase / 2],
    [-coupe.rearTrack / 2, coupe.estimatedHubHeight, coupe.wheelbase / 2],
    [coupe.rearTrack / 2, coupe.estimatedHubHeight, coupe.wheelbase / 2]
] as const

export const massCenter = [
    0, coupe.estimatedMassCenterHeight, coupe.wheelbase * (0.5 - coupe.frontWeightShare)
] as const
