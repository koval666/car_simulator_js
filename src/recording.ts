import { defaultSetup, type VehicleSetup } from './setup'
import type { Command } from './dynamics'
import { coupe } from './coupe'
import { stepsPerSecond } from './clock'

export type Run = {
    surface?: 'split' | 'slippery'
    steps: number
    changes: { step: number, command: Command }[]
}

export class Recording implements Run {
    readonly parameters = { coupe, stepsPerSecond, surface: 'parking', model: '14-v1' }
    readonly setup: Readonly<VehicleSetup>
    readonly roll: number
    readonly lift: number
    steps = 0
    changes: Run['changes'] = []

    constructor(roll = 0, lift = 0, setup: VehicleSetup = defaultSetup) {
        this.setup = Object.freeze({ ...setup })
        this.roll = roll
        this.lift = lift
    }

    append(command: Command) {
        const last = this.changes.at(-1)?.command
        if (!last || last.steering !== command.steering || last.gear !== command.gear ||
            last.clutch !== command.clutch || last.throttle !== command.throttle ||
            last.brake !== command.brake || last.handbrake !== command.handbrake) {
            this.changes.push({ step: this.steps, command })
        }
        this.steps++
    }
}

export class Replay {
    private index = 0
    readonly run: Run

    constructor(run: Run) {
        this.run = run
    }

    command(step: number) {
        const changes = this.run.changes
        while (this.index + 1 < changes.length && changes[this.index + 1].step <= step) this.index++
        return changes[this.index].command
    }
}
