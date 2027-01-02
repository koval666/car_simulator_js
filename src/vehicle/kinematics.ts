import type { AxleProfile, Kinematics } from './profile'

export type HubPose = {
    offsetX: number
    offsetZ: number
    steer: number
    camber: number
    slopeX: number
    slopeZ: number
    steeringGain: number
    steerSlope: number
}

export function createHubPose(): HubPose {
    return { offsetX: 0, offsetZ: 0, steer: 0, camber: 0, slopeX: 0, slopeZ: 0, steeringGain: 0, steerSlope: 0 }
}

export function sampleHub(pose: HubPose,
    table: Kinematics,
    bump: number,
    droop: number,
    travel: number,
    command: number,
    right: boolean) {

    const { travelSteps, steeringSteps, samples } = table
    const mirror = right ? -1 : 1
    const rowsPerMetre = travelSteps / (2 * (travel < 0 ? droop : bump))
    const row = Math.min(travelSteps, Math.max(0, travelSteps / 2 + travel * rowsPerMetre))
    const col = (1 + mirror * Math.max(-1, Math.min(1, command))) * steeringSteps / 2
    const i = Math.min(Math.floor(row), travelSteps - 1)
    const j = steeringSteps ? Math.min(Math.floor(col), steeringSteps - 1) : 0
    const u = row - i
    const v = col - j
    const stride = 4 * (steeringSteps + 1)
    const a = i * stride + 4 * j
    const b = steeringSteps ? a + 4 : a
    const c = a + stride
    const d = b + stride

    const x = samples[a] + v * (samples[b] - samples[a])
    const z = samples[a + 1] + v * (samples[b + 1] - samples[a + 1])
    const dx = samples[c] + v * (samples[d] - samples[c]) - x
    const dz = samples[c + 1] + v * (samples[d + 1] - samples[c + 1]) - z
    pose.offsetX = mirror * (x + u * dx)
    pose.offsetZ = z + u * dz
    pose.slopeX = mirror * dx * rowsPerMetre
    pose.slopeZ = dz * rowsPerMetre

    const steer = samples[a + 2] + u * (samples[c + 2] - samples[a + 2])
    const delta = samples[b + 2] + u * (samples[d + 2] - samples[b + 2]) - steer
    pose.steer = mirror * (steer + v * delta)
    pose.steeringGain = delta * steeringSteps / 2
    pose.steerSlope = mirror * rowsPerMetre * ((1 - v) * (samples[c + 2] - samples[a + 2])
        + v * (samples[d + 2] - samples[b + 2]))
    const camber = samples[a + 3] + u * (samples[c + 3] - samples[a + 3])
    const offset = table.camberOffset?.[right ? 1 : 0] ?? 0
    pose.camber = mirror * (camber + v * (samples[b + 3] + u * (samples[d + 3] - samples[b + 3]) - camber) - offset)
}

export function contactRateScale(meanSquaredDeflection: number, shoulderGap: number) {
    const gapSquared = shoulderGap ** 2
    if (2 * meanSquaredDeflection <= gapSquared) return 2
    return 1 + shoulderGap / Math.sqrt(4 * meanSquaredDeflection - gapSquared)
}

function solveHubGeometry(axle: AxleProfile,
    load: number,
    rate: number,
    rateScale: typeof contactRateScale,
    rightWheel = false) {
    const { tire, kinematics } = axle
    const shoulderGap = tire.radius - Math.sqrt(tire.radius ** 2 - tire.halfPatchLength ** 2)
    const hub = createHubPose()
    if (kinematics) sampleHub(hub, kinematics, axle.bump, axle.droop, 0, 0, rightWheel)
    const c = Math.cos(hub.camber), s = Math.sin(hub.camber)
    let lower = 0, upper = Math.hypot(tire.radius, tire.halfPatchWidth)
    for (let i = 0; i < 48; i++) {
        const height = (lower + upper) / 2
        let compression = 0
        let meanSquaredDeflection = 0
        for (const radius of [tire.radius, tire.radius - shoulderGap]) {
            const center = radius * c - height
            const edge = s * tire.halfPatchWidth
            const left = Math.max(0, center - edge)
            const middle = Math.max(0, center)
            const right = Math.max(0, center + edge)
            compression += (left + 2 * middle + right) / 8
            meanSquaredDeflection += (left ** 2 + 2 * middle ** 2 + right ** 2) / 8
        }
        if (compression * rate * rateScale(meanSquaredDeflection, shoulderGap) > load) lower = height
        else upper = height
    }
    return { shoulderGap, hubHeight: (lower + upper) / 2 }
}

export function staticHubGeometry(axle: AxleProfile, load: number, rate: number, right = false) {
    return solveHubGeometry(axle, load, rate, contactRateScale, right)
}

export function modelHubHeight(axle: AxleProfile, load: number) {
    // Привязка кузова и камеры в выпущенных моделях рассчитана без поправки жёсткости на кривизну протектора.
    return solveHubGeometry(axle, load, axle.tire.rate, () => 1).hubHeight
}
