export const stepsPerSecond = 500
export const forceHz = 250
export const dt = 1 / stepsPerSecond

export function nowMs() {
    return performance.timeOrigin + performance.now()
}

export class SimulationClock {
    private originMs = 0
    private originStep = 0
    steps = 0
    paused = true
    stepMs = 0

    resume(timeMs: number) {
        this.originStep = this.steps
        this.originMs = timeMs
        this.paused = false
    }

    deadline(step: number) {
        return this.originMs + (step - this.originStep) * 1000 / stepsPerSecond
    }

    pending(timeMs: number) {
        const elapsed = Math.floor((timeMs - this.originMs) * stepsPerSecond / 1000)
        return Math.max(0, this.originStep + elapsed - this.steps)
    }

    lag(timeMs: number) {
        return this.paused ? 0 : this.pending(timeMs) * 1000 / stepsPerSecond
    }
}
