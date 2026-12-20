import { dt } from '../../src/simulation/clock'
import { boxOffset, grGap, releaseGap } from './grContact'
import type { Frame } from './grRun'

export { grGap }
export type GrSample = Frame['cars'][number] & { ms: number }

const stepMs = dt * 1000
export const snapshotMs = 20
const maxAcceleration = 12
const accelerationMs = 250
export const expiryMs = 300
const confirmationMs = 50

function advance(car: GrSample, elapsedMs: number, previous?: GrSample): GrSample {
    const seconds = elapsedMs / 1000
    const yaw = car.yaw + seconds * car.yawRate
    let ax = 0
    let az = 0
    if (previous && previous.ms < car.ms && car.ms - previous.ms <= 100) {
        const scale = 1000 / (car.ms - previous.ms)
        const dx = (car.vx - previous.vx) * scale
        const dz = (car.vz - previous.vz) * scale
        if (Math.hypot(dx, dz) <= maxAcceleration) {
            ax = dx
            az = dz
        }
    }

    const duration = Math.min(elapsedMs, accelerationMs) / 1000
    const displacement = duration * (seconds - duration / 2)
    const vx = car.vx + ax * duration
    const vz = car.vz + az * duration
    return {
        ...car, ms: car.ms + elapsedMs, yaw, vx, vz, speed: Math.hypot(vx, vz),
        x: car.x + car.vx * seconds + ax * displacement + boxOffset * (Math.sin(yaw) - Math.sin(car.yaw)),
        z: car.z + car.vz * seconds + az * displacement + boxOffset * (Math.cos(yaw) - Math.cos(car.yaw)),
    }
}

function interpolate(a: GrSample, b: GrSample, ms: number): GrSample {
    const t = (ms - a.ms) / (b.ms - a.ms)
    const seconds = (b.ms - a.ms) / 1000
    const mix = (v: number, w: number) => v + (w - v) * t
    const hermite = (d: number, v: number, w: number) =>
        d * t * t * (3 - 2 * t) + seconds * t * (1 - t) * ((1 - t) * v - t * w)
    const angle = b.yaw - a.yaw
    const yaw = a.yaw + hermite(Math.atan2(Math.sin(angle), Math.cos(angle)), a.yawRate, b.yawRate)
    const vx = mix(a.vx, b.vx)
    const vz = mix(a.vz, b.vz)
    return {
        ms, yaw, vx, vz, speed: Math.hypot(vx, vz),
        yawRate: mix(a.yawRate, b.yawRate), torqueNm: mix(a.torqueNm, b.torqueNm),
        steering: mix(a.steering, b.steering), brake: mix(a.brake, b.brake),
        x: a.x + hermite(b.x - a.x, a.vx + boxOffset * a.yawRate * Math.cos(a.yaw),
            b.vx + boxOffset * b.yawRate * Math.cos(b.yaw)),
        z: a.z + hermite(b.z - a.z, a.vz - boxOffset * a.yawRate * Math.sin(a.yaw),
            b.vz - boxOffset * b.yawRate * Math.sin(b.yaw)),
    }
}

export function predictPose(history: readonly GrSample[], ms: number) {
    let lo = 0
    let hi = history.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (history[mid].ms <= ms) lo = mid + 1
        else hi = mid
    }
    if (!lo) return undefined

    const latest = history[lo - 1]
    const next = history[lo]
    const ageMs = ms - latest.ms
    if (!ageMs) return { pose: latest, ageMs, reliable: true, ghost: false }
    if (next && next.ms - latest.ms <= expiryMs) {
        return { pose: interpolate(latest, next, ms), ageMs: 0, reliable: true, ghost: false }
    }
    const pose = advance(latest, Math.min(ageMs, expiryMs), history[lo - 2])
    return { pose, ageMs, reliable: ageMs <= accelerationMs, ghost: ageMs > expiryMs }
}

export function confidentContact(a: GrSample, b: GrSample, ageMs: number) {
    if (!ageMs) return true
    if (ageMs > accelerationMs) return false

    const closing = (grGap(a, b) - grGap(advance(a, stepMs), advance(b, stepMs))) / dt
    if (closing <= maxAcceleration * ageMs / 1000) return false

    const uncertainty = maxAcceleration * ((ageMs + confirmationMs) ** 2 + confirmationMs ** 2) / 2e6
    return grGap(advance(a, confirmationMs), advance(b, confirmationMs)) < -uncertainty
}

export function sweepPair(a: readonly GrSample[],
    b: readonly GrSample[],
    fromMs: number,
    toMs: number) {
    for (let ms = fromMs; ms <= toMs; ms += stepMs) {
        const first = predictPose(a, ms)
        const second = predictPose(b, ms)
        if (!first?.reliable || !second?.reliable) continue
        if (grGap(first.pose, second.pose) <= 0) return { ms, a: first.pose, b: second.pose }
    }
}

type Episode = { start: number, end: number }

function recordedEpisodes(frames: readonly Frame[], a: number, b: number) {
    const episodes: Episode[] = []
    for (const { contacts, ms } of frames) {
        const contact = contacts.find(c => c.a === a && c.b === b)
        if (!contact) continue
        if (contact.started) episodes.push({ start: ms, end: ms })
        else episodes[episodes.length - 1].end = ms
    }
    return episodes
}

class EpisodeDetector {
    private touching = false
    readonly starts: number[] = []

    observe(ms: number, gap: number) {
        if (gap > releaseGap) this.touching = false
        if (!this.touching && gap <= 0) {
            this.touching = true
            this.starts.push(ms)
        }
    }
}

function compareEpisodes(episodes: Episode[], starts: number[]) {
    let falseHits = 0
    const unmatched = [...episodes]
    for (const ms of starts) {
        const i = unmatched.findIndex(e => ms >= e.start - snapshotMs && ms <= e.end + snapshotMs)
        if (i >= 0) unmatched.splice(i, 1)
        else falseHits++
    }
    return { missed: unmatched.length, falseHits }
}

function analysePair(frames: readonly Frame[], a: number, b: number, phaseMs: number) {
    const first: GrSample[] = []
    const second: GrSample[] = []
    const sampled = new EpisodeDetector()
    const reported = new EpisodeDetector()
    for (const { ms, cars } of frames) {
        const ownA = { ...cars[a], ms }
        const ownB = { ...cars[b], ms }
        if (ms % snapshotMs === phaseMs) {
            first.push(ownA)
            second.push(ownB)
            sampled.observe(ms, grGap(ownA, ownB))
        }
        if (!first.length) continue
        const seenByA = grGap(ownA, predictPose(second, ms)!.pose)
        const seenByB = grGap(predictPose(first, ms)!.pose, ownB)
        reported.observe(ms, Math.min(seenByA, seenByB))
    }

    const swept = new EpisodeDetector()
    for (let ms = phaseMs; ms <= first[first.length - 1].ms; ms += stepMs) {
        const gap = grGap(predictPose(first, ms)!.pose, predictPose(second, ms)!.pose)
        swept.observe(ms, gap)
    }
    return { sampled: sampled.starts, swept: swept.starts, reported: reported.starts }
}

export function grDetectionReport(frames: readonly Frame[]) {
    const phases = Array.from({ length: snapshotMs / stepMs }, (_, i) => ({
        phaseMs: i * stepMs, sampled: 0, swept: 0, reported: 0, missed: 0, falseHits: 0,
        reportedMissed: 0, reportedFalseHits: 0,
    }))
    let reference = 0
    for (let a = 0; a < frames[0].cars.length; a++) {
        for (let b = a + 1; b < frames[0].cars.length; b++) {
            const episodes = recordedEpisodes(frames, a, b)
            reference += episodes.length
            for (const phase of phases) {
                const { sampled, swept, reported } = analysePair(frames, a, b, phase.phaseMs)
                phase.sampled += sampled.length
                phase.swept += swept.length
                phase.reported += reported.length
                const geometry = compareEpisodes(episodes, swept)
                phase.missed += geometry.missed
                phase.falseHits += geometry.falseHits
                const owners = compareEpisodes(episodes, reported)
                phase.reportedMissed += owners.missed
                phase.reportedFalseHits += owners.falseHits
            }
        }
    }
    return { reference, phases }
}
