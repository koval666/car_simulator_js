import { readText, trySaveText } from '../storage/preferences'
import { LapComparison, TrackDayComparison } from '../timing/lapComparison'
import { displayDelta } from '../ui/lapPanel'
import { LapRecord } from '../timing/lapRecord'
import type { Course } from '../world/tracks/course'
import type { Pose } from '../rendering/poses'
import type { Display, TrackStart } from '../simulation/simulationProtocol'

const enabled = document.querySelector<HTMLInputElement>('#lap-ghost')!
const preference = 'timeAttack.ghost'

enabled.checked = readText(preference) !== 'off'
enabled.onchange = () => {
    trySaveText(preference, enabled.checked ? 'on' : 'off')
}

export class TimeAttack {
    deltaMs?: number
    private record?: LapRecord
    private course?: Course
    private comparison?: LapComparison
    private trackDay?: TrackDayComparison

    start(track?: { start: TrackStart, geometry: { course: Course } },
        mode: 'solo' | 'trackDay' | 'resetTrackDay' = 'solo') {

        this.comparison = undefined
        this.deltaMs = undefined
        this.record = undefined
        this.course = track?.geometry.course
        if (mode !== 'resetTrackDay') this.trackDay = undefined
        if (!track) return
        if (mode !== 'solo') {
            this.trackDay ??= new TrackDayComparison(track.geometry.course)
            this.trackDay.reset()
            return
        }
        this.record = new LapRecord(track.start)
        if (this.record.samples) this.comparison = new LapComparison(track.geometry.course, this.record.samples)
    }

    accept(data: Display) {
        if (this.trackDay) {
            if (data.results) {
                for (const result of data.results) this.trackDay.finish(result.lap, result.time)
            }
            const timing = data.timing
            if (timing) this.trackDay.record(timing.invalid ? 0 : timing.lap, timing.current, data.instruments.center)
            return
        }

        const samples = data.completedLap
        if (samples && this.course && this.record?.improve(samples)) {
            this.comparison = new LapComparison(this.course, samples)
        }
    }

    get personalBest() { return this.record?.time }
    get temporary() { return this.record?.samples && !this.record.saved }

    update(pose: Pose,
        timing: Display['timing'],
        velocity: number[],
        interpolationDelay: number) {

        if (!timing) return
        const time = timing.current - interpolationDelay
        const reference = timing.canCompare && time >= 0 ? this.trackDay ?? this.comparison : undefined
        const difference = reference?.delta(time, pose, velocity, timing.sectors.length === 2)
        this.deltaMs = difference === undefined ? undefined : Math.round(difference * 1000)
        displayDelta(this.deltaMs)
        if (enabled.checked && difference !== undefined) return this.comparison?.pose(time)
    }
}
