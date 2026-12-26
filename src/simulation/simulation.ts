import { LapTrace } from '../timing/lapTrace'
import { Quaternion, Vector3 } from 'three'
import { BoxContacts, WallContacts } from '../physics/collision'
import { bounds, parkingSurface, storeBox } from '../world/parking/parking'
import { Dynamics } from '../physics/dynamics'
import { LivePair } from '../multiplayer/livePair'
import { LiveGroup } from '../multiplayer/liveGroup'
import type { GroupMessage, GroupSlot } from '../multiplayer/groupTypes'
import { DriverAssists, Keyboard } from './driver'
import { SteeringAssist } from '../assists/steeringAssist'
import { SteeringGyro } from '../assists/steeringGyro'
import { tiltTarget } from '../input/tiltInput'
import { startLane } from '../world/parking/lanes'
import { Recording, Replay, type Run } from './recording'
import { maneuvers } from '../scenarios/maneuvers'
import { Measurement, Trial } from '../scenarios/trials'
import { PlaybackSignals, Signals } from '../audio/signals'
import { captureForceContact, captureInstruments, capturePose } from './telemetry'
import { SimulationClock, dt, nowMs } from './clock'
import { supportsLapTiming, type Course } from '../world/tracks/course'
import { LapTimer, type LapEvent } from '../timing/lapTimer'
import type { TrackSurface } from '../world/tracks/trackSurface'
import type {
    ChaseStep, Display, Input, PairMessage, Selection, Snapshot, ToSimulation, TrackDayMessage, TrackStart
} from './simulationProtocol'

function gridCenter(grid: NonNullable<TrackStart['gridStart']>, corridor: number[]) {
    let nearest = Infinity
    let offset = 0
    for (let i = 0; i < corridor.length; i += 4) {
        const x = (corridor[i] + corridor[i + 2]) / 2 - grid.x
        const z = (corridor[i + 1] + corridor[i + 3]) / 2 - grid.z
        const distance = x * x + z * z
        if (distance >= nearest) continue
        nearest = distance
        offset = x * Math.cos(grid.yaw) - z * Math.sin(grid.yaw)
    }
    return offset
}

function multiplayerStart(track: TrackStart | undefined,
    circuit: { surface: TrackSurface, course: Course } | undefined,
    slot: GroupSlot,
    largeGrid: boolean) {

    if (!track) return { x: Math.floor(slot / 4) * -6, y: 0, z: slot % 4 * 12, yaw: 0 }
    const { gridStart } = track
    if (!circuit || !gridStart) throw new Error('Для сетевого заезда нужна стартовая решётка')
    const { surface, course } = circuit
    const bridge = surface.multiLevel
    const first = bridge && slot % 2 === 0 ? track.start : gridStart
    const index = bridge ? Math.floor(slot / 2) : slot
    if (!largeGrid && !index) return first

    const { yaw } = first
    const center = largeGrid && !bridge ? gridCenter(first, course.corridor) : 0
    const side = largeGrid ? center + (index % 2 ? 2 : -2) : 0
    const behind = largeGrid ? Math.floor(index / 2) * 8 + index % 2 * 3 : index * 12
    const x = first.x + behind * Math.sin(yaw) + side * Math.cos(yaw)
    const z = first.z + behind * Math.cos(yaw) - side * Math.sin(yaw)
    const y = surface.heightAt(x, z, first.y)
    if (!Number.isFinite(y)) throw new Error('Под машиной нет покрытия трассы')
    return { x, y, z, yaw }
}

function environment(surface: TrackSurface | undefined, mode: Selection['mode']) {
    if (surface) return { surface, barriers: surface.walls && new WallContacts(surface.walls) }
    if (mode.kind === 'maneuver') return
    return { surface: parkingSurface, barriers: new BoxContacts(bounds, storeBox) }
}

type Control = Extract<ToSimulation, { type: 'input' | 'resume' | 'singleStep' | 'button' }>

const menuBrakeTarget = .35
const menuBrakeRiseSeconds = .7

class Controls {
    readonly queue: Control[] = []
    private readonly keys = new Keyboard()
    private readonly assists = new DriverAssists()
    private readonly steeringAssist = new SteeringAssist()
    private readonly gyro = new SteeringGyro()
    private input?: Input
    private menuBrake?: number
    private previousSteering = 0
    private steering = 0
    private durationMs = 0
    timeMs = 0

    clear() {
        this.queue.length = 0
        this.keys.clear()
        this.steeringAssist.reset()
        this.gyro.reset()
        this.assists.cancelEngineStart()
        this.input = undefined
        this.menuBrake = undefined
        this.timeMs = this.steering = this.durationMs = 0
    }

    startMenuBraking() {
        this.clear()
        this.menuBrake = 0
    }

    get inMenu() { return this.menuBrake !== undefined }

    get axis() { return this.input?.rawAxis ?? null }
    get liveForce() { return this.input?.liveForce }

    private wheelAt(timeMs: number, target: number) {
        const elapsedMs = timeMs - this.timeMs
        if (elapsedMs >= this.durationMs) return target
        return this.previousSteering + (target - this.previousSteering) * elapsedMs / this.durationMs
    }

    private apply(event: Control) {
        if (event.type === 'button') {
            const { code, pressed } = event.data
            if (code === 'KeyI' && pressed) this.assists.requestEngineStart()
            else if (pressed) this.keys.press(code)
            else this.keys.release(code)
            return
        }

        const wheel = this.input?.steeringSource === 'wheel'
        if (wheel && this.input?.axes) {
            this.previousSteering = this.wheelAt(event.timeMs, this.input.axes.steering)
        }
        const sourceChanged = this.input?.steeringSource !== event.data.steeringSource
        if (sourceChanged || this.input?.steeringGyro !== event.data.steeringGyro) this.gyro.reset()
        if (sourceChanged) {
            this.keys.resetSteering()
            this.steeringAssist.reset()
            this.steering = 0
        }
        this.durationMs = event.type === 'input' && wheel ? Math.min(40, event.timeMs - this.timeMs) : 0
        this.input = event.data
        this.timeMs = event.timeMs
        this.assists.autoClutch = event.data.autoClutch
        this.assists.autoShift = event.data.autoShift
    }

    command(car: Dynamics, dueMs: number) {
        if (this.menuBrake !== undefined) {
            this.menuBrake = Math.min(menuBrakeTarget, this.menuBrake + dt * menuBrakeTarget / menuBrakeRiseSeconds)
            const command = this.assists.command(dt, {
                steering: 0, throttle: 0, brake: this.menuBrake, handbrake: 0, clutch: 1
            }, car)
            command.throttle = 0
            return command
        }

        while (this.queue.length && this.queue[0].timeMs <= dueMs) this.apply(this.queue.shift()!)
        const input = this.input
        const source = input?.steeringSource
        const axes = input?.axes
        const touch = !!axes && (source === 'touch' || source === 'tilt')
        const canAssist = source === 'keyboard' || touch
        const assist = canAssist && input?.steeringAssist ? this.steeringAssist : undefined
        const offset = this.gyro.offset
        const keyboard = this.keys.sample(dt, car, offset, source === 'keyboard' ? assist : undefined)
        const controls = axes ? { ...axes, requested: keyboard.requested } : keyboard
        if (axes && source === 'wheel') {
            controls.steering = this.wheelAt(dueMs, axes.steering)
            controls.handbrake = keyboard.handbrake
        } else if (touch) {
            const tilt = input.tilt
            const target = tilt ? tiltTarget(axes.steering, car.speed, tilt) : axes.steering
            const t = tilt?.smoothing ? -Math.expm1(-dt * 1000 / tilt.smoothing) : 1
            this.steering += (target - this.steering) * t
            controls.steering = assist ? assist.limit(this.steering, car, dt, offset) : this.steering
        }

        if (!assist) this.steeringAssist.reset(controls.steering)
        if (canAssist && input?.steeringGyro) {
            controls.steering = this.gyro.correct(controls.steering, car, dt)
        }
        return this.assists.command(dt, controls, car)
    }
}

export class Simulation {
    readonly clock = new SimulationClock()
    readonly controls = new Controls()
    readonly car: Dynamics
    readonly pair?: LivePair
    readonly group?: LiveGroup
    get multiplayer() { return this.group ?? this.pair }
    readonly recording: Recording
    readonly replay?: Replay
    readonly title: string
    private readonly timer?: LapTimer
    private readonly trace?: LapTrace
    private readonly surface?: TrackSurface
    private readonly measurement?: Measurement
    private readonly audio = new Signals()
    private readonly acceleration = new Vector3()
    private readonly inverse = new Quaternion()
    private previous: Snapshot
    private current: Snapshot
    private distance = 0
    private handbrake = 0
    private readonly playbackSignals = new PlaybackSignals()
    private chase: ChaseStep[] = []

    constructor(selection: Selection,
        previousRecording?: Recording,
        circuit?: { surface: TrackSurface, course: Course },
        network?: { generation: number, send: (message: PairMessage | GroupMessage | TrackDayMessage) => void }) {

        this.surface = circuit?.surface

        const { mode, track } = selection
        const run: Run | undefined = mode.kind === 'replay' ? previousRecording
            : mode.kind === 'maneuver' ? maneuvers[mode.index]
            : mode.kind === 'trial' ? new Trial(mode.lane, mode.speed) : undefined
        const multiplayer = mode.kind === 'drive' ? mode.multiplayer : undefined
        const inRoom = multiplayer && 'limit' in multiplayer
        this.title = inRoom ? 'Заезд в комнате'
            : multiplayer ? ('slot' in multiplayer ? 'Заезд втроём' : 'Заезд вдвоём')
            : mode.kind === 'maneuver' ? maneuvers[mode.index].name
            : run instanceof Trial ? run.title : run ? 'Повтор' : 'Свободный заезд'
        if (run) this.replay = new Replay(run)
        const setup = this.replay?.setup ?? selection.setup
        const { roll = 0, lift = 0 } = run instanceof Recording ? run : mode.kind === 'drive' ? mode : {}
        this.recording = run && previousRecording ? previousRecording : new Recording(roll, lift, setup, track)
        const friction = run?.surface === 'split' ? (x: number) => x < 0 ? .25 : 1
            : run?.surface === 'slippery' ? () => .45 : undefined
        let start = track?.start
        if (multiplayer) {
            if (!network) throw new Error('Не подготовлен сетевой заезд')
            const slot = 'slot' in multiplayer ? multiplayer.slot : multiplayer.role === 'host' ? 0 : 1
            const largeGrid = 'slot' in multiplayer && (multiplayer.limit ?? 3) > 3
            start = multiplayerStart(track, circuit, slot, largeGrid)
        }
        this.car = new Dynamics(roll, start?.y ?? lift, run instanceof Trial ? 0 : undefined, friction,
            environment(this.surface, mode), setup)
        if (start) this.car.startRolling(start.x, start.z, start.yaw, 0)
        if (multiplayer && network) {
            if ('slot' in multiplayer) {
                this.group = new LiveGroup(multiplayer.slot, this.car, network.generation, network.send, multiplayer.limit)
            } else {
                this.pair = new LivePair(multiplayer.role === 'host', this.car, network.generation, network.send)
            }
        }

        if (circuit && track && supportsLapTiming(track.id) && (!multiplayer || inRoom)) {
            const report = inRoom && network ? (event: LapEvent) => network.send({ type: 'trackDay', event }) : undefined
            this.timer = new LapTimer(circuit.course, circuit.surface, this.car.center, report)
            if (!this.replay && !multiplayer) this.trace = new LapTrace()
        }

        if (run instanceof Trial) {
            startLane(this.car, run.lane, run.speed)
            this.measurement = new Measurement(run)
        }
        this.previous = this.current = { pose: capturePose(this.car), step: 0, dueMs: nowMs() }
    }

    get driverPaused() { return this.clock.paused || this.controls.inMenu }
    get finished() { return !!this.replay && this.clock.steps >= this.replay.run.steps }

    countOutsideWheels() {
        return this.timer?.countOutsideWheels(this.car)
    }

    interruptRoomLap(reason: string) {
        if (this.multiplayer) this.timer?.invalidate(reason)
    }

    get fallen() { return !this.replay && this.surface && this.car.center.y < this.surface.minimumHeight - 3 }
    get steering() { return this.current.pose.steering }

    result() {
        if (!this.measurement) return
        const { lane, speed, title } = this.measurement.trial
        return { lane, speed, title, rows: this.measurement.rows() }
    }

    step(dueMs: number) {
        const { car, clock } = this
        const command = this.replay ? this.replay.command(clock.steps) : this.controls.command(car, dueMs)
        if (!this.replay && !this.multiplayer) this.recording.append(command)
        this.handbrake = command.handbrake
        this.acceleration.copy(car.linear)
        const { x, z } = car.center
        car.step(dt, command)
        this.multiplayer?.step(clock.steps + 1, dueMs, command.brake, !this.controls.inMenu)
        this.distance += Math.hypot(car.center.x - x, car.center.z - z)
        const finish = this.timer?.step(car, clock.steps * dt, dt)
        if (finish && this.controls.inMenu) this.interruptRoomLap('Пауза')
        this.playbackSignals.append(this.audio.step(car, dt), clock.playbackRate)
        this.measurement?.sample(car, clock.steps)
        this.acceleration.sub(car.linear).multiplyScalar(-1 / dt).applyQuaternion(this.inverse.copy(car.orientation).invert())
        const pose = capturePose(car, command)
        this.trace?.record(this.current.pose, pose, clock.steps * dt, dt, finish)
        this.previous = this.current
        this.current = { step: ++clock.steps, dueMs, pose }
        this.chase.push({
            orientation: pose.orientation, height: pose.position[1],
            velocity: car.linear.toArray(), acceleration: -this.acceleration.z
        })
    }

    takeDisplay(diagnostics: boolean): Display {
        const { clock, car } = this
        const data = {
            pair: this.pair?.display(),
            group: this.group?.display(),
            previous: this.previous, current: this.current, playbackRate: clock.playbackRate,
            completedLap: this.trace?.takeCompleted(),
            distance: this.distance, results: this.timer?.takeResults(),
            timing: this.timer?.snapshot(clock.steps * dt),
            steeringNm: car.steeringTorque.totalNm, steeringInputMs: this.controls.timeMs,
            forceDetails: this.controls.liveForce ? {
                left: captureForceContact(car.wheels[0], car.steeringTorque.left),
                right: captureForceContact(car.wheels[1], car.steeringTorque.right),
                rearSlipRad: [car.wheels[2].slipAngle, car.wheels[3].slipAngle],
                rearUtilization: [car.wheels[2].appliedUtilization, car.wheels[3].appliedUtilization],
                speedMps: car.speed, yawRadPerSec: car.angular.y, lateralMps2: this.acceleration.x,
                axis: this.controls.axis,
            } : undefined,
            acceleration: this.acceleration.toArray(), stepMs: clock.stepMs, lagMs: clock.lag(nowMs()),
            recordedSteps: this.recording.steps,
            instruments: captureInstruments(this.car, this.handbrake, diagnostics),
            ...this.playbackSignals.take(), chase: this.chase
        }
        this.chase = []
        return data
    }
}
