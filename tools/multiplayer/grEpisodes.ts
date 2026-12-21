import type { Impact, Motion } from '../../src/multiplayer/grSteps'

export { applyMotion, motion, offsetPose, type Motion } from '../../src/multiplayer/grSteps'

export type GrEpisode = {
    id: number
    startMs: number
    endMs: number
    hostMs: number
    steps: number
    normalImpulse: number
    tangentImpulse: number
}

export type GrHit = Impact & { id: number, step: number }

export type GrEvent = {
    id: number
    step: number
    ms: number
    decisionMs: number
    status: 'applied' | 'corrected' | 'skipped'
}

export function recordHit(episodes: GrEpisode[], hostMs: number, impact: Impact): GrHit {
    const { ms, contact } = impact
    if (contact.started) {
        episodes.push({
            id: episodes.length + 1, startMs: ms, endMs: ms, hostMs,
            steps: 0, normalImpulse: 0, tangentImpulse: 0,
        })
    }
    const current = episodes.at(-1)!
    current.endMs = ms
    current.normalImpulse += contact.normalImpulse
    current.tangentImpulse += Math.abs(contact.tangentImpulse)
    current.steps++
    return { ...impact, id: current.id, step: current.steps }
}

export function accumulate(sum: Motion, impact: Impact, index: number, sign = 1) {
    const delta = impact.responses[index]
    const seconds = impact.ms / 1000
    sum.x += sign * (delta.x - seconds * delta.vx)
    sum.z += sign * (delta.z - seconds * delta.vz)
    sum.yaw -= sign * seconds * delta.spin
    sum.vx += sign * delta.vx
    sum.vz += sign * delta.vz
    sum.spin += sign * delta.spin
}
