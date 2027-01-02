import { readJson, trySaveJson } from '../storage/preferences'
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

    constructor(track: Pick<TrackStart, 'id' | 'physicsVersion'>, readonly experimental = false) {
        this.key = 'lap.v1.' + modelVersion() + '.' + track.id + '.' + track.physicsVersion
        if (experimental) this.key += '.customGrip'
        this.samples = memory.get(this.key)
        const stored = readJson(this.key)
        if (validSamples(stored) && stored.at(-1)![0] <= (this.time ?? Infinity)) {
            this.samples = stored
            this.saved = true
        }
    }

    get time() { return this.samples?.at(-1)?.[0] }

    improve(samples: LapSample[]) {
        if (samples.at(-1)![0] >= (this.time ?? Infinity)) return false
        this.samples = samples
        memory.set(this.key, samples)
        this.saved = trySaveJson(this.key, samples)
        return true
    }
}

export function lapTime(seconds?: number) {
    if (seconds === undefined) return '–:––.–––'
    const ms = Math.round(seconds * 1000)
    return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0')
}
