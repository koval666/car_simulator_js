export const periods = [1, 2, 4, 12, 30]
const enter = [30 ** 2, 100 ** 2, 300 ** 2, 1000 ** 2]
const leave = [40 ** 2, 120 ** 2, 350 ** 2, 1100 ** 2]

export function closestDistanceSquared(dx, dz, vx, vz) {
    const speedSquared = vx * vx + vz * vz
    const approach = -(dx * vx + dz * vz)
    const seconds = approach > 0 ? Math.min(0.5, approach / speedSquared) : 0
    return (dx + vx * seconds) ** 2 + (dz + vz * seconds) ** 2
}

export function nextBand(previous, distance) {
    let band = previous
    while (band > 0 && distance <= enter[band - 1]) band--
    while (band < leave.length && distance > leave[band]) band++
    return band
}
