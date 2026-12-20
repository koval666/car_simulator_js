import { stepsPerSecond } from '../simulation/clock'
import type { Dynamics } from '../physics/dynamics'
import { brakeX, lanes, startX } from '../world/parking/lanes'
import type { Run } from '../simulation/recording'

const coast = { steering: 0, gear: 0, clutch: 1, throttle: 0, brake: 0, handbrake: 0 }

export class Trial implements Run {
    readonly steps: number
    readonly changes: Run['changes']

    constructor(readonly lane: number, readonly speed: number) {
        const brakeStep = Math.ceil((brakeX - startX) * 3.6 / speed * stepsPerSecond)
        this.steps = brakeStep + 2.5 * stepsPerSecond
        this.changes = [
            { step: 0, command: coast },
            { step: brakeStep, command: { ...coast, brake: .65 } }
        ]
    }

    get title() { return lanes[this.lane].name + ' · ' + this.speed + ' км/ч' }
}

export class Measurement {
    private readonly wheels = ['ПЛ','ПП','ЗЛ','ЗП'].map(name =>
        ({ name, compression: 0, load: 0, airborne: 0, lastMotion: 0 }))
    private elapsed = 0

    constructor(readonly trial: Trial) {}

    sample(car: Dynamics, step: number) {
        if (step >= this.trial.changes[1].step) return
        if (car.center.x > lanes[this.trial.lane].endX + 1.8) this.elapsed++
        for (const w of car.wheels) {
            const result = this.wheels[w.index]
            result.compression = Math.max(result.compression, w.travel)
            result.load = Math.max(result.load, w.appliedLoad)
            if (!w.appliedLoad) result.airborne++
            if (Math.abs(w.travel) > .001 || Math.abs(w.speed) > .02) result.lastMotion = this.elapsed
        }
    }

    rows() {
        return this.wheels.map(w => [
            w.name, (w.compression * 1000).toFixed(1), w.load.toFixed(),
            (w.airborne * 1000 / stepsPerSecond).toFixed(1),
            this.elapsed - w.lastMotion < stepsPerSecond / 4 ? '—' : (w.lastMotion / stepsPerSecond).toFixed(2)
        ])
    }
}

export type TrialReport = { lane: number, speed: number, title: string, rows: string[][] }
