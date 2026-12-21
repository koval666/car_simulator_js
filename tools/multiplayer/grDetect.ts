import { dt } from '../../src/simulation/clock'
import { grGap, releaseGap } from '../../src/multiplayer/grContact'
import { accelerationMs, advance, maxAcceleration, predictPose, type GrSample } from '../../src/multiplayer/grPrediction'
import type { Frame } from './grRun'

export { grGap, predictPose, type GrSample }
export { expiryMs } from '../../src/multiplayer/grPrediction'
export const snapshotMs = 20
const stepMs = dt * 1000
const confirmationMs = 50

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
