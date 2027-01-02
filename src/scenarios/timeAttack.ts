import { readText, trySaveText } from '../storage/preferences'
import { LapComparison } from '../timing/lapComparison'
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
    private trackDay = false

    start(track?: { start: TrackStart, geometry: { course: Course } },
        mode: 'solo' | 'trackDay' | 'resetTrackDay' = 'solo',
        experimental = false) {

        this.deltaMs = undefined
        if (mode === 'resetTrackDay' && track && this.record?.experimental === experimental) return

        this.trackDay = mode !== 'solo'
        this.comparison = undefined
        this.course = track?.geometry.course
        this.record = track && new LapRecord(track.start, experimental)
        if (!this.trackDay && track && this.record?.samples) {
            this.comparison = new LapComparison(track.geometry.course, this.record.samples)
        }
    }

    accept(data: Display) {
        const samples = data.completedLap
        if (!samples || !this.course || !this.record) return
        this.record.improve(samples)
        if (samples.at(-1)![0] < (this.comparison?.duration ?? Infinity)) {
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
        const reference = timing.canCompare && time >= 0 ? this.comparison : undefined
        const difference = reference?.delta(time, pose, velocity, timing.sectors.length === 2)
        this.deltaMs = difference === undefined ? undefined : Math.round(difference * 1000)
        displayDelta(this.deltaMs)
        if (!this.trackDay && enabled.checked && difference !== undefined) return this.comparison?.pose(time)
    }
}
