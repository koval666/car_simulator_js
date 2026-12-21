const length = 4.3
const clearance = 0.005
const windowMs = 100

function position(frame, atMs) {
    return frame[4] + frame[6] * (atMs - frame[3] * 2) / 1000
}

function clearUntilPrediction(a, b, nowMs) {
    const commonMs = Math.min(a[3], b[3]) * 2
    const start = position(a, commonMs) - position(b, commonMs)
    const end = position(a, nowMs + windowMs) - position(b, nowMs + windowMs)
    return start * end > 0 && Math.min(Math.abs(start), Math.abs(end)) > length + clearance
}

function expired(frame, nowMs, allowedMs = windowMs) {
    return !frame || nowMs - frame[3] * 2 > allowedMs
}

export function createReturnProbe(from, to, middleMs) {
    const safety = {
        lastFarMs: null, firstNearMs: null, hostGhostMs: null, localBlockMs: null,
        contactMs: null, releaseMs: null, staleBlocked: 0, overlapBlocked: 0, unsafe: 0, attempts: 0
    }
    const forward = new Array()
    const reverse = new Array()
    let intervalMs = 0
    let reverseIntervalMs = 0
    let stableSince = null
    let blocked = true
    let crossed = false

    function accepted(receiver, owner, interval, nowMs, state) {
        if (owner === from) forward[receiver] = state
        if (owner === to) reverse[receiver] = state
        if (owner === to && receiver === from) reverseIntervalMs = interval
        if (owner !== from || receiver !== to) return

        intervalMs = interval
        if (state[1] === 1 && interval === 500) safety.lastFarMs = nowMs
        if (state[1] === 2 && interval <= 17) safety.firstNearMs ??= nowMs
    }

    function tick(nowMs, step, host, cars) {
        if (nowMs < middleMs) return

        const a = forward[host]
        const b = reverse[host]
        const localA = forward[to]
        const localB = reverse[from]
        const hostStale = expired(a, nowMs) || expired(b, nowMs)
        const localStale = expired(localA, nowMs, intervalMs + windowMs)
        const reverseStale = expired(localB, nowMs, reverseIntervalMs + windowMs)
        if (localStale) safety.localBlockMs ??= nowMs
        if (hostStale || a?.[1] === 2) safety.hostGhostMs ??= nowMs

        const current = !hostStale && !expired(localA, nowMs) && !expired(localB, nowMs)
            && a[1] === 2 && localA[1] === a[1] && localB[1] === b[1]
        if (current) {
            stableSince ??= nowMs
        } else {
            stableSince = null
            blocked = true
        }

        if (blocked && stableSince !== null && nowMs - stableSince >= windowMs
            && clearUntilPrediction(a, b, nowMs) && clearUntilPrediction(localA, localB, nowMs)) {
            blocked = false
        }

        const overlap = Math.abs(cars[from].x - cars[to].x) <= length
            && Math.abs(cars[from].z - cars[to].z) <= 1.8
        if (overlap) crossed = true
        if (crossed && !overlap) safety.releaseMs ??= nowMs

        safety.attempts++
        if (!blocked) {
            safety.contactMs ??= nowMs
            if (overlap || cars[from].appearance !== localA[1] || hostStale
                || expired(localA, nowMs) || expired(localB, nowMs)) safety.unsafe++
        } else {
            if (localStale || hostStale || reverseStale) safety.staleBlocked++
            if (overlap) safety.overlapBlocked++
        }
    }

    return { accepted, tick, safety }
}
