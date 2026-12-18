export const stepsPerSecond = 360
const maxStepsPerFrame = 24
type SimulationStep = (dt: number, stepInBatch: number, count: number) => void

export class SimulationClock {
    private readonly step: SimulationStep
    private frameOriginMs?: number
    private originSteps = 0
    private frameCount = 0
    private fpsOriginMs = 0
    private completedSteps = 0
    private stopped = false
    private frameRate = 0
    private averageStepMs = 0
    private pendingSteps = 0

    constructor(step: SimulationStep) {
        this.step = step
    }

    get paused() { return this.stopped }
    get steps() { return this.completedSteps }
    get seconds() { return this.completedSteps / stepsPerSecond }
    get fps() { return this.frameRate }
    get stepMs() { return this.averageStepMs }
    get lagMs() { return Math.floor(this.pendingSteps) * 1000 / stepsPerSecond }

    get alpha() {
        if (this.paused || this.steps === this.originSteps) return 1
        return Math.min(1, this.pendingSteps)
    }

    frame(nowMs: number, remaining = Infinity) {
        if (this.paused) return

        if (this.frameOriginMs === undefined) {
            this.frameOriginMs = nowMs
            this.fpsOriginMs = nowMs
            return
        }

        this.frameCount++
        const sampleMs = nowMs - this.fpsOriginMs
        if (sampleMs >= 500) {
            this.frameRate = this.frameCount * 1000 / sampleMs
            this.frameCount = 0
            this.fpsOriginMs = nowMs
        }

        const elapsedSteps = (nowMs - this.frameOriginMs) * stepsPerSecond / 1000
        const due = this.originSteps + elapsedSteps - this.completedSteps
        const count = Math.min(Math.floor(due + 1e-8), maxStepsPerFrame, remaining)
        if (count > 0) this.advance(count)
        this.pendingSteps = Math.max(0, this.originSteps + elapsedSteps - this.completedSteps)
    }

    private advance(count: number) {
        const startMs = performance.now()
        for (let i = 0; i < count; i++) {
            this.step(1 / stepsPerSecond, i, count)
            this.completedSteps++
        }
        this.averageStepMs = (performance.now() - startMs) / count
    }

    pause() {
        this.stopped = true
        this.clearFrameTiming()
    }

    togglePause() {
        if (this.paused) this.stopped = false
        else this.pause()
    }

    singleStep() {
        this.pause()
        this.advance(1)
        this.originSteps = this.completedSteps
    }

    reset() {
        this.completedSteps = 0
        this.averageStepMs = 0
        this.clearFrameTiming()
    }

    private clearFrameTiming() {
        this.frameOriginMs = undefined
        this.originSteps = this.completedSteps
        this.pendingSteps = 0
        this.frameCount = 0
        this.frameRate = 0
    }
}
