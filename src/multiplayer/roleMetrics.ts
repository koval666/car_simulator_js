import roleFields from './roleFields.json' with { type: 'json' }

type PlannedRole = 'rotation' | 'leave'
type Decision = {
    role: PlannedRole | 'reserve'
    reason: 'unknown' | 'quality' | 'loss' | 'ping' | 'average' | 'traffic' | 'accepted'
    size: number
    baselineBytes?: number
    candidateBytes?: number
    baselineRelayBytes?: number
    candidateRelayBytes?: number
    averageDeltaMs?: number
    worstDeltaMs?: number
    worstBand?: 30 | 50 | 80 | 100 | 'over'
}

type HostSample = {
    size: number
    averageMs: number
    worstMs: number
    turnBytesPerSecond: number
}

const warmupMs = 5000
const endMs = 15000

function capitalized(value: string) {
    return value[0].toUpperCase() + value.slice(1)
}

export class RoleMetrics {
    private readonly counts: Record<string, number> = {}
    private observation?: HostSample & { started: number, samples: number }

    private add(key: string, value = 1) {
        if (value > 0 && Number.isFinite(value)) this.counts[key] = (this.counts[key] ?? 0) + value
    }

    decision(result: Decision) {
        const { role, reason, size, baselineBytes, candidateBytes, baselineRelayBytes, candidateRelayBytes } = result
        this.add('role' + capitalized(role))
        this.add('role' + capitalized(reason))
        if (reason === 'accepted') this.add('roleAccepted' + capitalized(role))

        if (reason !== 'accepted' && reason !== 'ping' && reason !== 'average') return
        if (baselineBytes === undefined || candidateBytes === undefined
            || baselineRelayBytes === undefined || candidateRelayBytes === undefined) return

        const group = reason === 'accepted' ? 'roleAllow' : 'roleBlock'
        this.add(group)
        this.add(group + 'Size', size)
        this.add(group + 'Base', baselineBytes)
        this.add(group + 'Pick', candidateBytes)
        this.add(group + 'BaseRelay', baselineRelayBytes)
        this.add(group + 'PickRelay', candidateRelayBytes)

        const { averageDeltaMs, worstBand, worstDeltaMs } = result
        if (averageDeltaMs !== undefined) {
            this.add(group + 'PingCount')
            this.add(group + 'AverageUpMs', Math.max(0, averageDeltaMs))
            this.add(group + 'AverageDownMs', Math.max(0, -averageDeltaMs))
        }
        if (worstBand !== undefined && worstDeltaMs !== undefined) {
            const band = group + (worstBand === 'over' ? 'Over' : worstBand)
            this.add(band)
            this.add(band + 'Ms', Math.max(0, worstDeltaMs))
        }
    }

    start(role: PlannedRole, size: number) {
        this.stop()
        this.add('roleStart' + capitalized(role))
        this.observation = { size, started: performance.now(), samples: 0, averageMs: 0, worstMs: 0, turnBytesPerSecond: 0 }
    }

    get observing() {
        this.finishIfDue(performance.now())
        return this.observation !== undefined
    }

    observe(sample: HostSample) {
        const now = performance.now()
        this.finishIfDue(now)
        const current = this.observation
        if (!current) return
        if (current.size !== sample.size) {
            this.add('roleChanged')
            this.observation = undefined
            return
        }
        if (now - current.started < warmupMs) return

        current.samples++
        current.averageMs += sample.averageMs
        current.worstMs += sample.worstMs
        current.turnBytesPerSecond += sample.turnBytesPerSecond
    }

    private finishIfDue(now: number) {
        const current = this.observation
        if (!current || now - current.started < endMs) return
        this.observation = undefined
        if (!current.samples) {
            this.add('roleMissing')
            return
        }

        this.add('roleObserved')
        this.add('roleSamples', current.samples)
        this.add('roleObservedSize', current.size)
        this.add('roleObservedAverageMs', current.averageMs / current.samples)
        this.add('roleObservedWorstMs', current.worstMs / current.samples)
        this.add('roleObservedTurn', current.turnBytesPerSecond / current.samples)
    }

    stop() {
        this.finishIfDue(performance.now())
        if (!this.observation) return
        this.add('roleInterrupted')
        this.observation = undefined
    }

    summary() {
        this.finishIfDue(performance.now())
        const values = roleFields.map(key => Math.round(this.counts[key] ?? 0))
        while (values.at(-1) === 0) values.pop()
        if (values.length && JSON.stringify(values).length <= 470) return values
    }
}
