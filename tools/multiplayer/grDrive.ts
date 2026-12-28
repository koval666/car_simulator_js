import { SteeringAssist } from '../../src/assists/steeringAssist'
import { LivePair } from '../../src/multiplayer/livePair'
import { selectedVehicle } from '../../src/vehicle/catalog'
import { dt, SimulationClock, stepsPerSecond } from '../../src/simulation/clock'
import { DriverAssists } from '../../src/simulation/driver'
import type { DriveCommand, DriveEvent, DriveInput, DriveOutput } from './grDriveTypes'
import { sampleGrDriver, startGrDriver } from './grRun'

const flat = { vehicleId: selectedVehicle.id, y: 0, vy: 0, pitch: 0, roll: 0 }
const lagLimitMs = 250

function spatialEvent(event: DriveEvent) {
    if (event.type === 'claim') return { ...event, ...flat }
    if (event.type === 'decision') return { ...event, change: { ...event.change, y: 0, vy: 0 } }
    return event
}

function approach(current: number, target: number, step: number) {
    return current + Math.max(-step, Math.min(step, target - current))
}

function driver(host: boolean) {
    return {
        ...startGrDriver({ x: 0, z: host ? 0 : 12, speed: 0 }),
        steering: new SteeringAssist(), assists: new DriverAssists(),
    }
}

function advance(entry: ReturnType<typeof driver>, input: DriveInput) {
    const { command, car, assists, steering } = entry
    const turn = approach(command.steering, -input.steer, dt * (input.steer ? 1.6 : 3.2))
    if (car.drive.stalled && input.throttle > 0) assists.requestEngineStart()
    entry.command = assists.command(dt, {
        steering: steering.limit(turn, car, dt, 0),
        throttle: approach(command.throttle, input.throttle, dt * (input.throttle ? 2 : 5)),
        brake: input.brake, handbrake: 0, clutch: 0,
    }, car)
    car.step(dt, entry.command)
}

export class GrDrive {
    private readonly clock = new SimulationClock()
    private readonly pair: LivePair
    private entry: ReturnType<typeof driver>
    private input?: DriveInput
    private stopped = false
    private lag = 0

    constructor(private readonly host: boolean,
        hz: 30 | 60,
        private readonly emit: (output: DriveOutput) => void) {

        this.entry = driver(host)
        this.pair = new LivePair(host, this.entry.car, 1, message => {
            if (message.type === 'pairSnapshot') emit({ type: 'snapshot', snapshot: message.snapshot })
            else emit({ type: 'event', event: message.event })
        }, hz, true, text => emit({ type: 'log', text }))
    }

    command(message: DriveCommand, now: number) {
        switch (message.type) {
            case 'input':
                if (this.input && message.time < this.input.time) return
                this.input = message
                if (!message.active) this.stop()
                else if (!this.stopped && this.clock.paused) this.clock.resume(now)
                break
            case 'link':
                this.pair.link(message.connected, message.offsetMs)
                break
            case 'reset':
                this.entry = driver(this.host)
                this.pair.reset(this.entry.car)
                this.spawn(now)
                break
            case 'resume':
                if (this.stopped && this.input?.active && now - this.input.time <= lagLimitMs) {
                    this.stopped = false
                    this.pair.resume()
                    this.spawn(now)
                }
                break
            case 'snapshot':
                this.pair.receive({ ...message.snapshot, ...flat, steer: 0, brake: false })
                break
            case 'event':
                this.pair.receiveEvent(spatialEvent(message.event))
        }
    }

    private stop() {
        if (this.stopped) return
        this.stopped = true
        this.clock.paused = true
        this.pair.stop()
        this.emit({ type: 'log', text: 'Расчёт остановлен. Для возврата продолжите заезд.' })
        this.frame()
    }

    private spawn(now: number) {
        this.lag = 0
        this.clock.steps = 0
        if (!this.stopped && this.input?.active) this.clock.resume(now)
        this.frame()
    }

    tick(now: number) {
        if (!this.input || this.clock.paused) return
        const clock = this.clock
        this.lag = clock.lag(now)
        if (this.lag > lagLimitMs || now - this.input.time > lagLimitMs) {
            this.stop()
            return
        }

        let frameDue = false
        const target = clock.steps + clock.pending(now)
        while (clock.steps < target) {
            clock.steps++
            advance(this.entry, this.input)
            this.pair.step(clock.steps, clock.deadline(clock.steps), this.entry.command.brake)
            if (clock.steps * 60 % stepsPerSecond < 60) frameDue = true
        }
        if (frameDue) this.frame()
    }

    private frame() {
        const { ghost, remote, contacts, gap, ageMs } = this.pair.display()
        const { x, z, yaw, speed } = sampleGrDriver(this.entry)
        const { drive } = this.entry.car
        this.emit({
            type: 'frame', local: { x, z, yaw, ghost, alpha: ghost ? .46 : 1 }, remote,
            age: ageMs ?? -1, step: this.clock.steps, speed: speed * 3.6, gear: drive.gear,
            rpm: drive.omega * 30 / Math.PI, contacts, gap: gap ?? -1,
            lag: this.lag, stopped: this.stopped,
        })
    }
}
