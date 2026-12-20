import { Quaternion, Vector3 } from 'three'
import type { PoseData } from '../simulation/telemetry'

export type LapSample = [number, number, number, number, number, number, number, number]
export type Finish = { time: number, improved: boolean }

export class LapTrace {
    private samples: LapSample[] = []
    private interval = .05
    private start?: number
    private completed?: LapSample[]

    record(previous: PoseData,
        current: PoseData,
        elapsed: number,
        dt: number,
        finish?: Finish) {

        if (finish) {
            const t = (finish.time - elapsed) / dt
            const p = new Vector3().fromArray(previous.position).lerp(new Vector3().fromArray(current.position), t)
            const q = new Quaternion().fromArray(previous.orientation).slerp(new Quaternion().fromArray(current.orientation), t)
            if (finish.improved && this.start !== undefined) {
                this.samples.push([finish.time - this.start, p.x, p.y, p.z, q.x, q.y, q.z, q.w])
                this.completed = this.samples
            }
            this.start = finish.time
            this.samples = [[0, p.x, p.y, p.z, q.x, q.y, q.z, q.w]]
            this.interval = .05
        }
        if (this.start === undefined) return
        const time = elapsed + dt - this.start
        if (time + 1e-8 < this.interval * this.samples.length) return
        const [x, y, z] = current.position
        const [a, b, c, d] = current.orientation
        this.samples.push([time, x, y, z, a, b, c, d])
        if (this.samples.length >= 12000) {
            this.samples = this.samples.filter((_, i) => i % 2 === 0)
            this.interval *= 2
        }
    }

    takeCompleted() {
        const result = this.completed
        this.completed = undefined
        return result
    }
}
