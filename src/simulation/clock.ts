export const stepsPerSecond = 400
export const forceHz = 200
export const viewHz = 120
export const dt = 1 / stepsPerSecond

export function nowMs() {
    return performance.timeOrigin + performance.now()
}

export class SimulationClock {
    private originMs = 0
    private originStep = 0
    private rate = 1
    steps = 0
    paused = true
    stepMs = 0

    resume(timeMs: number) {
        this.originStep = this.steps
        this.originMs = timeMs
        this.paused = false
    }

    get playbackRate() { return this.rate }

    setPlaybackRate(rate: number, timeMs: number) {
        if (!this.paused) {
            const position = this.position(timeMs)
            this.originStep = this.rate > 1 ? this.steps + (position % 1) : position
            this.originMs = timeMs
        }
        this.rate = rate
    }

    limitLag(timeMs: number, maximumMs: number) {
        const excess = timeMs - this.deadline(this.steps) - maximumMs
        if (excess > 0) this.originMs += excess
    }

    private position(timeMs: number) {
        return this.originStep + (timeMs - this.originMs) * stepsPerSecond * this.rate / 1000
    }

    deadline(step: number) {
        return this.originMs + (step - this.originStep) * 1000 / (stepsPerSecond * this.rate)
    }

    pending(timeMs: number) {
        return Math.max(0, Math.floor(this.position(timeMs)) - this.steps)
    }

    lag(timeMs: number) {
        return this.paused ? 0 : this.pending(timeMs) * 1000 / (stepsPerSecond * this.rate)
    }
}
