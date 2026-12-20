import type { Display } from '../simulation/simulationProtocol'
import { nowMs } from '../simulation/clock'

type Interval = {
    startMs: number
    frames: number
    maxGapMs: number
    maxRenderMs: number
    maxLagMs: number
    maxStepMs: number
    finishWorkMs?: number
    step: number
    lap?: number
    deltaMs?: number
}

const intervalMs = 100
const capacity = 50

export class FrameHistory {
    private intervals: Interval[] = []
    private next = 0
    private previousMs?: number
    private gapMs?: number
    private renderMs?: number
    private finishWorkMs?: number

    reset() {
        this.intervals = []
        this.next = 0
        this.previousMs = this.gapMs = this.renderMs = this.finishWorkMs = undefined
    }

    recordFinish(durationMs: number) {
        this.finishWorkMs = durationMs
    }

    record(startMs: number, frame: Display, deltaMs?: number) {
        this.gapMs = this.previousMs === undefined ? undefined : startMs - this.previousMs
        this.previousMs = startMs
        let interval = this.intervals[(this.next + capacity - 1) % capacity]
        if (!interval || startMs - interval.startMs >= intervalMs) {
            interval = {
                startMs, frames: 0, maxGapMs: 0, maxRenderMs: 0, maxStepMs: 0, maxLagMs: 0,
                step: frame.current.step
            }
            this.intervals[this.next] = interval
            this.next = (this.next + 1) % capacity
        }
        interval.frames++
        interval.maxGapMs = Math.max(interval.maxGapMs, this.gapMs ?? 0)
        this.renderMs = nowMs() - startMs
        interval.maxRenderMs = Math.max(interval.maxRenderMs, this.renderMs)
        interval.maxLagMs = Math.max(interval.maxLagMs, frame.lagMs)
        interval.maxStepMs = Math.max(interval.maxStepMs, frame.stepMs)
        interval.step = frame.current.step
        interval.lap = frame.timing?.lap
        interval.deltaMs = deltaMs
        if (this.finishWorkMs !== undefined) {
            interval.finishWorkMs = this.finishWorkMs
            this.finishWorkMs = undefined
        }
    }

    snapshot(timeMs: number) {
        const history = this.intervals.filter(row => row.startMs >= timeMs - capacity * intervalMs)
            .sort((a, b) => a.startMs - b.startMs).map(row => ({ ...row }))
        return {
            history, lastGapMs: this.gapMs, lastRenderMs: this.renderMs, pendingFinishWorkMs: this.finishWorkMs,
            lastFrameMs: this.previousMs, maxGapMs: Math.max(0, ...history.map(row => row.maxGapMs))
        }
    }
}
