import { modelVersion } from '../simulation/recording'
import type { LapSample } from './lapTrace'
import type { TrackStart } from '../simulation/simulationProtocol'

const memory = new Map<string, LapSample[]>()

function validSamples(value: unknown): value is LapSample[] {
    return Array.isArray(value) && value.length >= 2 && value.length <= 12000 &&
        value[0]?.[0] === 0 && value.every((row, i) => Array.isArray(row) &&
            row.length === 8 && row.every(Number.isFinite) && (!i || row[0] > value[i - 1][0]) &&
            Math.abs(Math.hypot(row[4], row[5], row[6], row[7]) - 1) < .001)
}

export class LapRecord {
    private readonly key: string
    samples?: LapSample[]
    saved = false

    constructor(track: Pick<TrackStart, 'id' | 'physicsVersion'>) {
        this.key = 'lap.v1.' + modelVersion + '.' + track.id + '.' + track.physicsVersion
        this.samples = memory.get(this.key)
        try {
            const raw = localStorage.getItem(this.key)
            if (!raw) return
            const stored: unknown = JSON.parse(raw)
            if (validSamples(stored) && stored.at(-1)![0] <= (this.time ?? Infinity)) {
                this.samples = stored
                this.saved = true
            }
        } catch {
            return
        }
    }

    get time() { return this.samples?.at(-1)?.[0] }

    improve(samples: LapSample[]) {
        if (samples.at(-1)![0] >= (this.time ?? Infinity)) return false
        this.samples = samples
        this.saved = false
        memory.set(this.key, samples)
        try {
            localStorage.setItem(this.key, JSON.stringify(samples))
            this.saved = true
        } catch {
            return true
        }
        return true
    }
}

export function lapTime(seconds?: number) {
    if (seconds === undefined) return '–:––.–––'
    const ms = Math.round(seconds * 1000)
    return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0')
}
