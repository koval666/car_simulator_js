import { batchCapacity } from './forwardBudget.js'
import { forwardBytes, snapshotBytesFor } from './grRoomPackets.js'
import { compareQuality } from './grRoomQuality.js'
import { tunnelOverhead } from './grRoomRelay.js'

export function estimateTurnTraffic(host, slots, { limit, bots = 0, relayCount, via }) {
    const own = snapshotBytesFor(limit)
    const forwarded = slots.length - 2 + bots
    const batchCount = Math.ceil(forwarded / batchCapacity(forwardBytes))
    let fromHost = 0
    let toHost = 0
    let relayBytes = 0
    for (const peer of slots) {
        if (peer === host) continue
        const middle = via?.(peer)
        const tunnel = middle !== undefined
        const first = relayCount(host, tunnel ? middle : peer)
        const second = tunnel ? relayCount(middle, peer) : 0
        if (![first, second].every(count => count === 0 || count === 1 || count === 2)) return

        const extra = tunnel ? tunnelOverhead : 0
        const down = 60 * (own + forwarded * forwardBytes + extra * (1 + batchCount))
        const up = 60 * (own + extra)
        const legs = Number(first > 0) + Number(second > 0)
        fromHost += down * legs
        toHost += up * legs
        relayBytes += (down + up) * (first + second)
    }
    return { fromHost, toHost, relayBytes }
}

function pingLimit(ping) {
    if (ping <= 30) return { band: 30, growth: 20 }
    if (ping <= 50) return { band: 50, growth: 15 }
    if (ping <= 80) return { band: 80, growth: 10 }
    if (ping <= 100) return { band: 100, growth: 5 }
    return { band: 'over', growth: 0 }
}

function compareGuests(baseline, candidate, decision) {
    let total = 0
    let count = 0
    let margin = Infinity
    let loss = false
    for (const [guest, sample] of baseline.samples) {
        if (guest === candidate.peer) continue
        const other = candidate.samples.get(guest)
        if (other[1] > sample[1]) loss = true
        const ping = other[2] / 2
        const delta = ping - sample[2] / 2
        const { band, growth } = pingLimit(ping)
        total += delta
        count++
        if (growth - delta < margin) {
            margin = growth - delta
            decision.worstDeltaMs = delta
            decision.worstBand = band
        }
    }
    if (count) decision.averageDeltaMs = total / count
    if (loss) return 'loss'
    if (margin < 0) return 'ping'
    if (count && total > 10 * count) return 'average'
}

export function compareTurn(role, size, baseline, candidate) {
    const decision = { role, size, reason: 'unknown' }
    if (!baseline || !candidate) return decision
    const before = baseline.traffic
    const after = candidate.traffic
    decision.baselineBytes = before.fromHost + before.toHost
    decision.candidateBytes = after.fromHost + after.toHost
    decision.baselineRelayBytes = before.relayBytes
    decision.candidateRelayBytes = after.relayBytes
    const issue = compareGuests(baseline, candidate, decision)
    if (decision.candidateBytes > decision.baselineBytes
        || decision.candidateBytes === decision.baselineBytes && after.relayBytes >= before.relayBytes) {
        decision.reason = 'traffic'
    } else if (!baseline.quality.suitable || !candidate.quality.suitable || compareQuality(baseline.quality, candidate.quality)) {
        decision.reason = 'quality'
    } else if (issue) {
        decision.reason = issue
    } else {
        decision.reason = 'accepted'
    }
    return decision
}
