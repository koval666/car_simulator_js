import { dt } from '../../src/simulation/clock'
import { accumulate, motion, type GrHit, type Motion } from './grEpisodes'

const intervalMs = 4 * dt * 1000

type Continuation = {
    id: number
    step: number
    ms: number
    fromMs: number
    count: number
    contact: { nx: number, nz: number, started: false }
    totals: Motion[]
}

export type GrInterval = GrHit | Continuation
export type IntervalDecision = {
    type: 'interval'
    throughMs: number
    intervals: GrInterval[]
    rejected: boolean
}

export type IntervalMetrics = {
    packets: number
    intervals: number
    starts: number
    applied: number
    corrected: number
    skipped: number
}

export function summarizeHits(hits: GrHit[]): GrInterval[] {
    const intervals: GrInterval[] = []
    let group: Continuation | undefined
    for (const hit of hits) {
        const { id, step, ms, contact } = hit
        if (contact.started) {
            intervals.push(hit)
            group = undefined
            continue
        }
        if (group?.id !== id || ms - group.fromMs >= intervalMs) {
            group = {
                id, step, ms, fromMs: ms, count: 0,
                contact: { nx: contact.nx, nz: contact.nz, started: false },
                totals: [motion(), motion()],
            }
            intervals.push(group)
        }
        group.ms = ms
        group.step = step
        group.count++
        group.contact.nx = contact.nx
        group.contact.nz = contact.nz
        for (const i of [0, 1]) accumulate(group.totals[i], hit, i)
    }
    return intervals
}

export function addMotion(sum: Motion, delta: Motion) {
    sum.x += delta.x
    sum.z += delta.z
    sum.yaw += delta.yaw
    sum.vx += delta.vx
    sum.vz += delta.vz
    sum.spin += delta.spin
}
