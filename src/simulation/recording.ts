import { defaultSetup, normalizeSetup, type Electronics, type VehicleSetup } from '../vehicle/setup'
import type { Command } from '../physics/dynamics'
import type { TrackPackage } from '../world/tracks/trackPackage'
import { vehicleProfile } from '../vehicle/coupe'
import { stepsPerSecond } from './clock'
import { vehicleHash } from '../vehicle/catalog'

export function modelVersion() {
    return ['26-v10', vehicleProfile.id, vehicleHash].join('.')
}

export type Run = {
    surface?: 'split' | 'slippery'
    steps: number
    changes: { step: number, command: Command }[]
}

type TrackStart = Pick<TrackPackage['manifest'], 'id' | 'physicsVersion' | 'start'>

export class Recording implements Run {
    readonly parameters
    readonly setup: Readonly<VehicleSetup>
    readonly roll: number
    readonly lift: number
    steps = 0
    changes: Run['changes'] = []
    readonly electronicsChanges = new Map<number, Electronics>()

    constructor(roll = 0,
        lift = 0,
        setup: Partial<VehicleSetup> = defaultSetup,
        track?: TrackStart) {

        const location = track
            ? { surface: track.id, physicsVersion: track.physicsVersion, start: { ...track.start } }
            : { surface: 'parking' }
        this.parameters = { vehicle: vehicleProfile.id, stepsPerSecond, model: modelVersion(), ...location }
        this.setup = Object.freeze(normalizeSetup(setup))
        this.roll = roll
        this.lift = lift
    }

    incompatibilityReason(track?: TrackStart) {
        if (this.parameters.model !== modelVersion()) return 'Заезд записан с другой версией физической модели.'
        if (this.parameters.stepsPerSecond !== stepsPerSecond) {
            return `Частота физики в записи — ${this.parameters.stepsPerSecond} Гц. Для повтора требуется ${stepsPerSecond} Гц.`
        }

        const { surface, physicsVersion, start } = this.parameters
        if (surface !== (track?.id ?? 'parking')) return 'Заезд записан на другой площадке.'
        if (!track) return
        if (physicsVersion !== track.physicsVersion) return 'Для записи нужна другая версия покрытия трассы.'

        const { x, y, z, yaw } = track.start
        if (!start || start.x !== x || start.y !== y || start.z !== z || start.yaw !== yaw) {
            return 'Стартовая позиция трассы изменилась с момента записи.'
        }
    }

    append(command: Command, electronics?: Electronics) {
        if (electronics) this.electronicsChanges.set(this.steps, electronics)
        const last = this.changes.at(-1)?.command
        if (!last || last.steering !== command.steering || last.gear !== command.gear ||
            last.startEngine !== command.startEngine ||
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
    readonly setup?: Readonly<VehicleSetup>

    constructor(run: Run) {
        this.run = run
        if (run instanceof Recording) this.setup = Object.freeze(normalizeSetup(run.setup))
    }

    command(step: number) {
        const changes = this.run.changes
        while (this.index + 1 < changes.length && changes[this.index + 1].step <= step) this.index++
        return changes[this.index].command
    }
}
