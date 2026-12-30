import type { Wheel } from '../physics/contact'
import { wheelVibrationMask } from '../simulation/vibration'
import { staticLoad, vehicleProfile } from '../vehicle/coupe'
import { carrierSpeed } from '../physics/driveline'
import type { Dynamics } from '../physics/dynamics'
import type { BarrierContacts } from '../physics/collision'
import { finalDrive } from '../physics/powertrain'
import { audioFrameSize, audioPacketSteps, packAudioFrames, type WorkletPacket } from './protocol'

export type SoundEvent = {
    kind: 'shift' | 'lash' | 'impact' | 'stop' | 'wall' | 'backfire'
    wheel: number
    level: number
    boost?: boolean
}

function wheelSignal(wheel: Wheel, dt: number) {
    const { work } = wheel
    return {
        contact: wheel.appliedLoad > 0,
        speed: Math.abs(wheel.contactSpeed),
        spin: Math.abs(wheel.rimSpeed),
        rolling: wheel.rollingWork / dt,
        slip: work.slip / dt,
        longitudinal: work.slip ? work.longitudinal / work.slip : 0,
        grip: Math.min(1, wheel.appliedUtilization),
        // Math.min с нулём на асфальте переводит поле в целочисленное представление V8 до первого поребрика.
        rough: work.curbShare > 1 ? 1 : work.curbShare,
        roughSlip: work.curbSlip / dt,
        grass: work.grassShare,
        gravel: work.gravelShare,
        looseSlip: work.looseSlip / dt,
        damper: wheel.damper * Math.abs(wheel.speed)
    }
}

function sampleFrame(car: Dynamics,
    dt: number,
    rpm: number,
    scrape: number,
    scrapedWheel: number,
    events: SoundEvent[],
    vibrationMask: number) {

    const drive = car.drive
    const [fl, fr, rl, rr] = car.wheels
    const front = (fl.omega + fr.omega) / 2
    const rear = (rl.omega + rr.omega) / 2
    const carrier = carrierSpeed(front, rear)
    const frontTorque = fl.driveTorque + fr.driveTorque
    const centerLock = frontTorque - vehicleProfile.transmission.frontShare * drive.axleTorque
    const differential = Math.abs(centerLock * (front - rear))
        + Math.abs((fl.driveTorque - fr.driveTorque) * (fl.omega - fr.omega)) / 2
        + Math.abs((rl.driveTorque - rr.driveTorque) * (rl.omega - rr.omega)) / 2
    const input = carrier * drive.ratio
    const torque = drive.clutchTorque
    return {
        rpm,
        load: drive.load,
        throttle: drive.throttle,
        firing: drive.firing,
        gear: drive.gear,
        shaft: carrier * finalDrive,
        input,
        torque,
        clutch: Math.abs(torque * (drive.omega - input)),
        differential,
        speed: car.linear.length(),
        scrape,
        scrapedWheel,
        wheels: car.wheels.map(wheel => wheelSignal(wheel, dt)),
        events,
        vibrationMask
    }
}

export type WheelSignal = ReturnType<typeof wheelSignal>
type SimulationFrame = ReturnType<typeof sampleFrame>
export type Frame = Omit<SimulationFrame, 'vibrationMask'>

export class PlaybackSignals {
    private frames: Frame[] = []
    private vibrationMasks: number[] = []
    private events: SoundEvent[] = []
    private duration = 0
    private count = 0
    private output?: MessagePort
    private readonly packet: Frame[] = []
    private readonly packetValues = new Float64Array(audioPacketSteps * audioFrameSize)

    setOutput(port: MessagePort | undefined) {
        this.output?.close()
        this.output = port
        this.packet.length = 0
    }

    private emit(frame: SimulationFrame) {
        this.frames.push(frame)
        this.vibrationMasks.push(frame.vibrationMask)
        this.count++
        if (!this.output) return

        this.packet.push(frame)
        if (this.packet.length < audioPacketSteps) return

        const packet: WorkletPacket = {
            first: this.count - this.packet.length,
            ...packAudioFrames(this.packet, this.packetValues)
        }
        this.output.postMessage(packet)
        this.packet.length = 0
    }

    append(frame: SimulationFrame, rate: number) {
        this.duration += 1 / rate
        const end = Math.round(this.duration)
        if (end === this.count) {
            if (frame.events.length) this.events.push(...frame.events)
            return
        }

        if (this.events.length) {
            frame.events.unshift(...this.events)
            this.events = []
        }
        this.emit(frame)
        if (this.count === end) return

        const sustain = frame.events.length ? { ...frame, events: [] } : frame
        while (this.count < end) this.emit(sustain)
    }

    take() {
        const signals = this.frames
        const vibrationMasks = this.vibrationMasks
        this.frames = []
        this.vibrationMasks = []
        return { first: this.count - signals.length + 1, signals, vibrationMasks }
    }
}

class SuspensionEvents {
    private background?: number
    private previousLoad = 0
    private impulse = 0
    private impactLevel = 0
    private stopDirection = 0
    private hardStop = false

    step(wheel: Wheel, dt: number, events: SoundEvent[]) {
        const load = wheel.appliedLoad
        this.background ??= load
        const excess = load - this.background
        const rise = load - this.previousLoad
        const landing = this.previousLoad === 0 && load > 0 && this.background === 0
        this.previousLoad = load
        this.background = load ? this.background + excess * (1 - Math.exp(-dt / .06)) : 0

        const threshold = wheel.appliedSlope ? 300 : 1200
        const attack = rise > 12000 * dt && excess > threshold && load > staticLoad(wheel.index < 2) + 400
        const boost = this.impulse > 0
        if (boost && excess < 180 && rise <= 0) {
            this.impulse = this.impactLevel = 0
        } else if (landing || attack || (boost && rise > 0 && excess > 0)) {
            this.impulse += excess * dt
            const level = Math.sqrt(this.impulse / (this.impulse + 60))
            events.push({ kind: 'impact', wheel: wheel.index, level: level - this.impactLevel, boost })
            this.impactLevel = level
        }

        const direction = Math.sign(wheel.stopForce)
        const hard = Math.abs(wheel.stop.impulse)
        const entry = direction !== 0 && direction !== this.stopDirection
        if (entry || (hard && !this.hardStop)) {
            const level = hard ? .7 + .3 * hard / (hard + 40) : Math.min(.55, .2 * Math.abs(wheel.speed))
            events.push({ kind: 'stop', wheel: wheel.index, level, boost: !entry && !!this.stopDirection })
        }
        this.stopDirection = direction
        this.hardStop = hard > 0
    }
}

export class Signals {
    private readonly suspension = Array.from({ length: 4 }, () => new SuspensionEvents())
    private readonly wallLevel = new Float64Array(16)
    private readonly wallHold = new Float64Array(16)
    private readonly wallEnergy = new Float64Array(16)
    private direction = 0
    private loadedTime = 0
    private backfireTime = 0
    private held?: SimulationFrame

    private backfire(throttle: number, rpm: number, dt: number, events: SoundEvent[]) {
        const settings = vehicleProfile.sound.backfire
        if (!settings) return
        if (throttle >= settings.triggerGas) {
            this.backfireTime = .15
            return
        }
        if (this.backfireTime <= 0) return
        this.backfireTime -= dt
        if (throttle > settings.maxGas) return

        this.backfireTime = 0
        if (rpm >= settings.minRpm && rpm <= settings.maxRpm) {
            events.push({ kind: 'backfire', wheel: -1, level: .24 })
        }
    }

    private transmission(car: Dynamics, dt: number, events: SoundEvent[]) {
        const drive = car.drive
        if (drive.shifted) {
            events.push({ kind: 'shift', wheel: -1, level: .7 })
            this.direction = this.loadedTime = 0
        }
        const torque = drive.clutchTorque
        if (Math.abs(torque) < 14) return

        const direction = Math.sign(torque)
        if (direction !== this.direction) {
            if (this.loadedTime >= .08) {
                events.push({ kind: 'lash', wheel: -1, level: Math.min(1, .25 + Math.abs(torque) / vehicleProfile.sound.driveTorque) })
            }
            this.loadedTime = 0
            this.direction = direction
        }
        this.loadedTime += dt
    }

    private walls(barriers: BarrierContacts | undefined, dt: number, events: SoundEvent[]) {
        let scrape = 0
        let scrapedWheel = -1
        if (!barriers) return { scrape, scrapedWheel }

        let strongest = 0
        let touching = 0
        for (const contact of barriers.activeContacts()) {
            const wheel = (contact.arm.z > 0 ? 2 : 0) + (contact.arm.x > 0 ? 1 : 0)
            const index = 4 * contact.face + wheel
            touching |= 1 << index
            const approach = Math.max(0, -contact.normalSpeed)
            if (approach > .1) this.wallEnergy[index] += contact.impulse * approach / 2

            const power = contact.impulse / dt * Math.abs(contact.tangentSpeed)
            scrape += power
            if (power > strongest) {
                strongest = power
                scrapedWheel = wheel
            }
        }
        for (let i = 0; i < this.wallEnergy.length; i++) {
            if (!(touching & (1 << i))) {
                this.wallHold[i] -= dt
                if (this.wallHold[i] <= 0) this.wallLevel[i] = this.wallEnergy[i] = 0
                continue
            }

            this.wallHold[i] = .05
            const energy = this.wallEnergy[i]
            if (energy < 2) continue

            const level = Math.sqrt(energy / (energy + 1500))
            const body = vehicleProfile.sound.body
            if (body && level < body.minimum) continue
            const previous = this.wallLevel[i]
            if (level - previous < .01) continue
            events.push({ kind: 'wall', wheel: i % 4, level: (level - previous) * (body?.gain ?? 1), boost: previous > 0 })
            this.wallLevel[i] = level
        }
        return { scrape, scrapedWheel }
    }

    step(car: Dynamics, dt: number) {
        const events: SoundEvent[] = []
        this.transmission(car, dt, events)
        const drive = car.drive
        let vibrationMask = 0
        for (const wheel of car.wheels) {
            this.suspension[wheel.index].step(wheel, dt, events)
            vibrationMask |= wheelVibrationMask(wheel, drive.throttle)
        }
        const { scrape, scrapedWheel } = this.walls(car.barriers, dt, events)
        const rpm = drive.omega * 30 / Math.PI
        this.backfire(drive.throttle, rpm, dt, events)

        const held = this.held
        if (held && held.gear === drive.gear && held.firing === drive.firing) {
            this.held = undefined
            return { ...held, scrape, scrapedWheel, events, vibrationMask }
        }

        this.held = sampleFrame(car, dt, rpm, scrape, scrapedWheel, events, vibrationMask)
        return this.held
    }
}
