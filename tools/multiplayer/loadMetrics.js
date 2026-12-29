import { canUseForContact, displayAgeMs, maxAgeMs, nodeCount, stateBytes } from './distribution.js'

function createRole(role, members) {
    return {
        role, members, sentBytes: 0, receivedBytes: 0, sentPackets: 0, receivedPackets: 0,
        sentStates: 0, accepted: 0, dropped: 0, droppedStates: 0, rejected: 0,
        queueBytes: 0, simulatedQueueBytes: 0
    }
}

export function histogramPercentile(bins, count, fraction) {
    let remaining = Math.ceil(count * fraction)
    for (let ms = 0; remaining > 0 && ms < bins.length; ms++) {
        remaining -= bins[ms] ?? 0
        if (remaining <= 0) return ms
    }
    return null
}

function createAgeSample(profile) {
    const ages = new Array()
    let samples = 0
    let missing = 0
    let stale = 0
    let fullRate = 0
    let peakAgeMs = 0

    function observe(sourceMs, intervalMs, nowMs) {
        samples++
        if (sourceMs < 0) {
            missing++
            return
        }

        const age = nowMs - sourceMs
        if (profile && age > maxAgeMs) stale++
        const bin = Math.round(age)
        ages[bin] = (ages[bin] ?? 0) + 1
        if (intervalMs <= 17) fullRate++
        peakAgeMs = Math.max(peakAgeMs, age)
    }

    function report() {
        const p95Ms = histogramPercentile(ages, samples - missing, 0.95)
        const summary = { samples, missing, fullRate, p95Ms, maxMs: samples > missing ? peakAgeMs : null }
        return profile ? { ...summary, stale } : summary
    }

    return { observe, report }
}

function createContactSample(displayLimit) {
    const totals = {
        samples: 0, admitted: 0, unavailable: 0, staleVisible: 0, displayOnlyAtReceipt: 0,
        blockedVisible: 0, unsafe: 0
    }
    let minAgeMs = Infinity
    let maxVisibleAgeMs = 0

    function observe(sourceMs, eligibleOnArrival, admitted, nowMs) {
        const age = nowMs - sourceMs
        totals.samples++
        if (admitted) {
            totals.admitted++
            if (sourceMs < 0 || age > maxAgeMs) totals.unsafe++
        }

        if (sourceMs < 0 || age > displayLimit) {
            totals.unavailable++
        } else if (age > maxAgeMs) {
            totals.staleVisible++
            if (!eligibleOnArrival) totals.displayOnlyAtReceipt++
            if (!admitted) totals.blockedVisible++
            minAgeMs = Math.min(minAgeMs, age)
            maxVisibleAgeMs = Math.max(maxVisibleAgeMs, age)
        }
    }

    function report() {
        return {
            ...totals, minAgeMs: totals.staleVisible ? minAgeMs : null,
            maxAgeMs: totals.staleVisible ? maxVisibleAgeMs : null
        }
    }

    return { observe, report }
}

function createFreshnessProbe(cars, dense, profile, display) {
    const count = cars.length
    const source = new Float64Array(count * count).fill(-1)
    const intervals = new Float64Array(count * count)
    const approach = createAgeSample(profile)
    const headOn = createAgeSample(profile)
    const entry = createAgeSample(profile)
    const near = profile && !dense ? createAgeSample(profile) : null
    const inside = near ? new Uint8Array(count * count) : null
    const eligible = new Uint8Array(count * count)
    const displayLimit = display ? displayAgeMs : maxAgeMs
    const contact = createContactSample(displayLimit)
    const nearContact = createContactSample(displayLimit)
    let entered = false

    function observePair(sample, i, j, nowMs) {
        const first = i * count + j
        const second = j * count + i
        sample.observe(source[first], intervals[first], nowMs)
        sample.observe(source[second], intervals[second], nowMs)
    }

    function checkContact(i, j, nowMs, entering) {
        const first = i * count + j
        const second = j * count + i
        const admitted = eligible[first] && eligible[second]
            && canUseForContact(source[first], nowMs) && canUseForContact(source[second], nowMs)
        contact.observe(source[first], eligible[first], admitted, nowMs)
        contact.observe(source[second], eligible[second], admitted, nowMs)
        if (entering) {
            nearContact.observe(source[first], eligible[first], admitted, nowMs)
            nearContact.observe(source[second], eligible[second], admitted, nowMs)
        }
    }

    function tick(nowMs) {
        if (nowMs < 500) return

        for (let i = nodeCount; i < count; i++) {
            const a = cars[i]
            for (let j = i + 1; j < count; j++) {
                const b = cars[j]
                const dx = b.x - a.x
                const dz = b.z - a.z
                const distance2 = dx * dx + dz * dz
                if (profile) {
                    const index = i * count + j
                    const close = distance2 <= 30 ** 2
                    const entering = inside && close && !inside[index]
                    if (entering) observePair(near, i, j, nowMs)
                    if (close) checkContact(i, j, nowMs, entering)
                    if (inside) inside[index] = Number(close)
                }
                if (dense) {
                    if (distance2 > 30 ** 2) continue
                } else {
                    if (distance2 > 60 ** 2) continue
                    if (dx * (b.vx - a.vx) + dz * (b.vz - a.vz) >= 0) continue
                    const meeting = i === 3 && j === 4
                    if (distance2 <= 30 ** 2) {
                        if (meeting && !entered) {
                            observePair(entry, i, j, nowMs)
                            entered = true
                        }
                        continue
                    }
                    if (meeting) observePair(headOn, i, j, nowMs)
                }
                observePair(approach, i, j, nowMs)
            }
        }
    }

    function report() {
        const summary = { approach: approach.report() }
        if (profile) Object.assign(summary, { contact: contact.report() })
        if (dense) return summary
        const meeting = { ...summary, headOn: headOn.report(), entry: entry.report() }
        return near ? { ...meeting, near: near.report(), nearContact: nearContact.report() } : meeting
    }

    function accepted(to, owner, sourceMs, intervalMs, contactEligible) {
        const index = to * count + owner
        source[index] = sourceMs
        intervals[index] = intervalMs
        eligible[index] = Number(contactEligible)
    }

    return { accepted, tick, report }
}

function createTransferProbe(count) {
    const previous = new Float64Array(count).fill(-1)
    const arrivals = new Float64Array(count * count).fill(-1)
    const intervals = new Float64Array(count * count)
    const transfer = { expected: count - nodeCount, recovered: 0, firstMs: null, lastMs: null, gapMs: null }
    const streams = { expected: transfer.expected * (count - 1), recovered: 0, lastMs: null, gapMs: null, excessMs: null }
    let switchedAt
    let nextHost

    function switched(nowMs, host) {
        switchedAt = nowMs
        nextHost = host
    }

    function accepted(to, owner, intervalMs, host, nowMs) {
        const index = to * count + owner
        if (nextHost === undefined) {
            previous[to] = nowMs
            arrivals[index] = nowMs
            intervals[index] = intervalMs
            return
        }
        if (host !== nextHost || arrivals[index] === Infinity) return

        const delay = nowMs - switchedAt
        streams.recovered++
        streams.lastMs = delay
        if (arrivals[index] >= 0) {
            const gap = nowMs - arrivals[index]
            const target = owner === 15 && to === 10
            const worst = streams.gapMs === null || gap > streams.gapMs
            if (target || worst) {
                const direction = {
                    from: owner, to, beforeMs: arrivals[index], afterMs: nowMs,
                    intervalMs: intervals[index], gapMs: gap
                }
                if (target) streams.target = direction
                if (worst) {
                    streams.gapMs = gap
                    streams.worst = direction
                }
            }
            streams.excessMs = Math.max(streams.excessMs ?? 0, gap - intervals[index])
        }
        arrivals[index] = Infinity

        if (previous[to] === Infinity) return
        transfer.recovered++
        transfer.firstMs ??= delay
        transfer.lastMs = delay
        if (previous[to] >= 0) transfer.gapMs = Math.max(transfer.gapMs ?? 0, nowMs - previous[to])
        previous[to] = Infinity
    }

    return { switched, accepted, transfer, streams }
}

export function createLoadMetrics({ count, scenario, migrate = true, profile = null, display = false }, cars, probe) {
    const nodes = Math.min(nodeCount, count)
    const roles = [createRole('host', 1), createRole('reserve', nodes - 1)]
    if (count > nodes) roles.push(createRole('client', count - nodes))
    const direct = Array.from({ length: nodes }, () => new Uint32Array(count))
    const freshness = createFreshnessProbe(cars, scenario === 'dense', profile, display)
    const handover = createTransferProbe(count)
    const workTimes = new Array()
    const reasons = {}

    function roleOf(id, host) {
        return id === host ? roles[0] : id < nodeCount ? roles[1] : roles[2]
    }

    function report(elapsedMs) {
        const mbpsPerByte = 8 / (elapsedMs * 1000)
        const outMbps = roles.reduce((total, role) => total + role.sentBytes, 0) * mbpsPerByte
        workTimes.sort((a, b) => a - b)
        const workP95Ms = workTimes[Math.ceil(workTimes.length * 0.95) - 1] ?? null
        const nodes = direct.map((counts, id) => {
            const min = Math.min(...counts.filter((_, owner) => owner !== id))
            return { id, minHz: min * 1000 / elapsedMs }
        })

        return {
            ticks: workTimes.length, workP95Ms, outMbps, nodes, reasons,
            ...freshness.report(),
            transfer: migrate ? handover.transfer : null,
            streams: migrate ? handover.streams : null,
            roles: roles.map(role => ({
                ...role,
                outMbps: role.sentBytes * mbpsPerByte / role.members,
                inMbps: role.receivedBytes * mbpsPerByte / role.members,
                payloadMbps: role.sentStates * stateBytes * mbpsPerByte / role.members,
                hz: role.accepted * 1000 / (elapsedMs * role.members * (count - 1))
            }))
        }
    }

    return {
        report,
        switched: handover.switched,
        retry: probe?.retry,
        declined: probe?.declined,
        loss: probe?.loss,
        ack: probe?.ack,
        ackLoss: probe?.ackLoss,
        tick(nowMs, step, host) {
            freshness.tick(nowMs)
            probe?.tick?.(nowMs, step, host, cars)
        },
        work(cpuMs) {
            workTimes.push(cpuMs)
        },
        sent(from, to, bytes, stateCount, bufferedBytes, host) {
            const role = roleOf(from, host)
            role.sentPackets++
            role.sentBytes += bytes
            role.sentStates += stateCount
            role.queueBytes = Math.max(role.queueBytes, bufferedBytes)
        },
        queued(from, to, bytes, host) {
            const role = roleOf(from, host)
            role.simulatedQueueBytes = Math.max(role.simulatedQueueBytes, bytes)
        },
        received(from, to, bytes, host) {
            const role = roleOf(to, host)
            role.receivedPackets++
            role.receivedBytes += bytes
        },
        dropped(from, to, reason, stateCount, host) {
            const role = roleOf(from, host)
            role.dropped++
            role.droppedStates += stateCount
            reasons[reason] = (reasons[reason] ?? 0) + 1
        },
        rejected(to, reason, host) {
            roleOf(to, host).rejected++
            reasons[reason] = (reasons[reason] ?? 0) + 1
        },
        accepted(to, owner, sourceMs, intervalMs, host, nowMs, state, contactEligible) {
            roleOf(to, host).accepted++
            probe?.accepted?.(to, owner, sourceMs, intervalMs, host, nowMs, state)
            if (to < nodeCount) {
                direct[to][owner]++
                return
            }

            freshness.accepted(to, owner, sourceMs, intervalMs, contactEligible)
            handover.accepted(to, owner, intervalMs, host, nowMs)
        }
    }
}
