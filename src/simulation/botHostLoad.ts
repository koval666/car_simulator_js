import { stepsPerSecond } from './clock'

const highLagMs = 80
const lagGrowthMs = 20
const minHighLagSteps = 10
const overloadStepShare = .1
const recoveryStepShare = .9
const overloadSeconds = 3
const recoverySeconds = 15
const interruptionRecoverySeconds = 60

export class BotHostLoad {
    private highLagSteps = 0
    private initialLagMs = 0
    private steps = 0
    private overloadedSteps = 0
    private stableSteps = 0
    private overloadedSeconds = 0
    private stableSeconds = 0
    private requiredStableSeconds = recoverySeconds

    private resetWindows() {
        this.highLagSteps = 0
        this.steps = this.overloadedSteps = this.stableSteps = 0
        this.overloadedSeconds = this.stableSeconds = 0
    }

    recordPause(interrupted: boolean): -1 | undefined {
        this.resetWindows()
        if (!interrupted) return

        this.requiredStableSeconds = interruptionRecoverySeconds
        return -1
    }

    private isLagGrowing(lagMs: number) {
        if (lagMs <= highLagMs) {
            this.highLagSteps = 0
            return false
        }
        if (!this.highLagSteps || lagMs < this.initialLagMs) {
            this.initialLagMs = lagMs
            this.highLagSteps = 0
        }
        return ++this.highLagSteps >= minHighLagSteps && lagMs - this.initialLagMs >= lagGrowthMs
    }

    recordStep(lagMs: number, inputAgeMs: number): -1 | 1 | undefined {
        if (this.isLagGrowing(lagMs)) {
            this.resetWindows()
            return -1
        }

        if (lagMs > 40 || inputAgeMs > 80) this.overloadedSteps++
        if (lagMs <= 20 && inputAgeMs <= 50) this.stableSteps++
        if (++this.steps < stepsPerSecond) return

        const overloaded = this.overloadedSteps >= this.steps * overloadStepShare
        const stable = this.stableSteps > this.steps * recoveryStepShare
        this.steps = this.overloadedSteps = this.stableSteps = 0
        this.overloadedSeconds = overloaded ? this.overloadedSeconds + 1 : 0
        this.stableSeconds = stable ? this.stableSeconds + 1 : 0

        if (this.overloadedSeconds === overloadSeconds) {
            this.resetWindows()
            return -1
        }
        if (this.stableSeconds === this.requiredStableSeconds) {
            this.requiredStableSeconds = recoverySeconds
            this.stableSeconds = 0
            return 1
        }
    }
}
