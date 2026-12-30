import { LapTrace } from '../timing/lapTrace'
import { Quaternion, Vector3 } from 'three'
import { BoxContacts, WallContacts } from '../physics/collision'
import { bounds, parkingSurface, storeBox } from '../world/parking/parking'
import { Dynamics, type Command } from '../physics/dynamics'
import { LivePair } from '../multiplayer/livePair'
import { BotLine, botVehicle } from '../multiplayer/botLine'
import { selectedVehicle } from '../vehicle/catalog'
import { normalizeElectronics, type Electronics } from '../vehicle/setup'
import { allowsVehicle, restrictedTrackSlug } from '../world/tracks/access'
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
import { captureBody, captureForceContact, captureInstruments, capturePose, type BodyPose } from './telemetry'
import { SimulationClock, dt, nowMs, stepsPerSecond, viewHz } from './clock'
import { supportsLapTiming, type Course } from '../world/tracks/course'
import { LapTimer, type LapEvent } from '../timing/lapTimer'
import type { TrackSurface } from '../world/tracks/trackSurface'
import type {
    ChaseStep, Display, Input, Mode, Multiplayer, PairMessage, Selection, Snapshot, ToSimulation, TrackDayMessage, TrackStart
} from './simulationProtocol'

function multiplayerStart(track: TrackStart | undefined,
    surface: TrackSurface | undefined,
    multiplayer: Multiplayer) {

    const slot = 'slot' in multiplayer ? multiplayer.slot : multiplayer.role === 'host' ? 0 : 1
    if (!track) {
        const index = 'pit' in multiplayer ? multiplayer.pit : slot
        return { x: Math.floor(index / 4) * -6, y: 0, z: index % 4 * 12, yaw: 0 }
    }
    if (!surface) throw new Error('Для сетевого заезда нужна поверхность трассы')

    const restricted = restrictedTrackSlug(track.id)
    if (restricted) {
        if (!allowsVehicle(restricted, selectedVehicle.id)) throw new Error('Этот автомобиль недоступен на трассе')
        if ('pit' in multiplayer) {
            if (multiplayer.limit > track.pitStarts.length) throw new Error('В питах недостаточно мест')
            if (multiplayer.botLine && !allowsVehicle(restricted, botVehicle.id)) {
                throw new Error('Автомобиль бота недоступен на трассе')
            }
        }
    }
    if (restricted || 'pit' in multiplayer) {
        const start = track.pitStarts['pit' in multiplayer ? multiplayer.pit : slot]
        if (!start) throw new Error('Стартовое место в питах недоступно')
        return start
    }

    const first = surface.multiLevel && slot % 2 === 0 ? track.start : track.gridStart
    const index = surface.multiLevel ? Math.floor(slot / 2) : slot
    if (!index) return first

    const { yaw } = first
    const x = first.x + index * 12 * Math.sin(yaw)
    const z = first.z + index * 12 * Math.cos(yaw)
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

function touchSmoothingMs(gesture: Input['touchSmoothing'], current: number, target: number) {
    if (!gesture) return 0
    if (gesture === 'release') return 60
    return current * target < 0 ? 25 : 40
}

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

        const analog = this.input?.steeringSource === 'wheel' || this.input?.steeringSource === 'gamepad'
        if (analog && this.input?.axes) {
            this.previousSteering = this.wheelAt(event.timeMs, this.input.axes.steering)
        }
        const sourceChanged = this.input?.steeringSource !== event.data.steeringSource
        if (sourceChanged || this.input?.steeringGyro !== event.data.steeringGyro) this.gyro.reset()
        if (sourceChanged) {
            this.keys.resetSteering()
            this.steeringAssist.reset()
            this.steering = 0
        }
        this.durationMs = event.type === 'input' && analog ? Math.min(40, event.timeMs - this.timeMs) : 0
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
        if (axes && (source === 'wheel' || source === 'gamepad')) {
            controls.steering = this.wheelAt(dueMs, axes.steering)
            controls.handbrake = keyboard.handbrake
        } else if (touch) {
            const tilt = input.tilt
            const target = tilt ? tiltTarget(axes.steering, car.speed, tilt) : axes.steering
            const smoothing = tilt?.smoothing ?? touchSmoothingMs(input.touchSmoothing, this.steering, target)
            const t = smoothing ? -Math.expm1(-dt * 1000 / smoothing) : 1
            this.steering += (target - this.steering) * t
            if (input.touchSmoothing && !target && Math.abs(this.steering) < .001) this.steering = 0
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
    group?: LiveGroup
    inRoom: boolean
    get multiplayer() { return this.group ?? this.pair }
    readonly recording: Recording
    readonly replay?: Replay
    readonly title: string
    private readonly mode: Mode['kind']
    private pendingElectronics?: Electronics
    private timer?: LapTimer
    private trace?: LapTrace
    private traceBody?: BodyPose
    private readonly surface?: TrackSurface
    private readonly measurement?: Measurement
    private readonly audio = new Signals()
    private readonly acceleration = new Vector3()
    private readonly inverse = new Quaternion()
    private previous: Snapshot
    private current: Snapshot
    private distance = 0
    private lastCommand?: Command
    private dueMs: number
    private readonly playbackSignals = new PlaybackSignals()
    private chase: ChaseStep[] = []

    constructor(selection: Selection,
        previousRecording?: Recording,
        circuit?: { surface: TrackSurface, course: Course },
        network?: { generation: number, send: (message: PairMessage | GroupMessage | TrackDayMessage) => void }) {

        this.surface = circuit?.surface

        const { mode, track } = selection
        this.mode = mode.kind
        const run: Run | undefined = mode.kind === 'replay' ? previousRecording
            : mode.kind === 'maneuver' ? maneuvers[mode.index]
            : mode.kind === 'trial' ? new Trial(mode.lane, mode.speed) : undefined
        const multiplayer = mode.kind === 'drive' ? mode.multiplayer : undefined
        this.inRoom = !!multiplayer && 'limit' in multiplayer
        this.title = this.inRoom ? 'Заезд в комнате'
            : multiplayer ? ('slot' in multiplayer ? 'Заезд втроём' : 'Заезд вдвоём')
            : mode.kind === 'maneuver' ? maneuvers[mode.index].name
            : run instanceof Trial ? run.title : run ? 'Повтор' : 'Свободный заезд'
        if (run) this.replay = new Replay(run)
        const { roll = 0, lift = 0 } = run instanceof Recording ? run : mode.kind === 'drive' ? mode : {}
        this.recording = run && previousRecording ? previousRecording : new Recording(roll, lift, selection.setup, track)
        const setup = this.replay ? this.replay.setup ?? selection.setup : this.recording.setup
        const friction = run?.surface === 'split' ? (x: number) => x < 0 ? .25 : 1
            : run?.surface === 'slippery' ? () => .45 : undefined
        let start = track?.start
        if (multiplayer) {
            if (!network) throw new Error('Не подготовлен сетевой заезд')
            start = multiplayerStart(track, this.surface, multiplayer)
        }
        this.car = new Dynamics(roll, start?.y ?? lift, run instanceof Trial ? 0 : undefined, friction,
            environment(this.surface, mode), { ...setup }, false)
        if (start) this.car.startRolling(start.x, start.z, start.yaw, 0)
        if (multiplayer && network) {
            if ('slot' in multiplayer) {
                const line = 'botLine' in multiplayer && multiplayer.botLine && circuit
                    ? new BotLine(multiplayer.botLine, circuit.course, circuit.surface) : undefined
                this.group = new LiveGroup(multiplayer.slot, this.car, network.generation, network.send,
                    multiplayer.limit, line)
            } else {
                this.pair = new LivePair(multiplayer.role === 'host', this.car, network.generation, network.send)
            }
        }

        if (circuit && track && supportsLapTiming(track.id) && (!multiplayer || this.inRoom)) {
            const report = this.inRoom && network ? (event: LapEvent) => network.send({ type: 'trackDay', event }) : undefined
            this.timer = new LapTimer(circuit.course, circuit.surface, this.car.center, report)
            if (!this.replay) this.trace = new LapTrace()
        }

        if (run instanceof Trial) {
            startLane(this.car, run.lane, run.speed)
            this.measurement = new Measurement(run)
        }
        this.previous = this.current = { pose: capturePose(this.car), poseStep: 0 }
        this.dueMs = nowMs()
    }

    attachRoom(slot: GroupSlot,
        limit: number,
        circuit: { surface: TrackSurface, course: Course },
        send: (message: GroupMessage | TrackDayMessage) => void) {

        this.group = new LiveGroup(slot, this.car, 1, send, limit)
        this.group.protectEntry()
        this.inRoom = true
        this.timer = new LapTimer(circuit.course, circuit.surface, this.car.center, event => send({ type: 'trackDay', event }))
        this.trace = new LapTrace()
        this.traceBody = captureBody(this.car)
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
    get steering() { return this.lastCommand?.steering ?? 0 }

    result() {
        if (!this.measurement) return
        const { lane, speed, title } = this.measurement.trial
        return { lane, speed, title, rows: this.measurement.rows() }
    }

    queueElectronics(settings: Electronics) {
        if (this.mode !== 'drive') return
        this.pendingElectronics = normalizeElectronics(settings)
    }

    step(dueMs: number) {
        const { car, clock } = this
        const electronics = this.mode === 'replay'
            ? this.recording.electronicsChanges.get(clock.steps) : this.pendingElectronics
        if (electronics) {
            car.setup.abs = electronics.abs
            car.setup.tc = electronics.tc
            car.setup.tcStrength = electronics.tcStrength
            this.pendingElectronics = undefined
        }

        const command = this.replay ? this.replay.command(clock.steps) : this.controls.command(car, dueMs)
        if (!this.replay && !this.multiplayer) this.recording.append(command, electronics)

        this.lastCommand = command
        this.acceleration.copy(car.linear)
        const { x, z } = car.center
        car.step(dt, command, this.group?.dragReduction)
        this.multiplayer?.step(clock.steps + 1, dueMs, command.brake, !this.controls.inMenu)
        this.distance += Math.hypot(car.center.x - x, car.center.z - z)
        const finish = this.timer?.step(car, clock.steps * dt, dt)
        if (finish && this.controls.inMenu) this.interruptRoomLap('Пауза')
        this.playbackSignals.append(this.audio.step(car, dt), clock.playbackRate)
        this.measurement?.sample(car, clock.steps)
        this.acceleration.sub(car.linear).multiplyScalar(-1 / dt).applyQuaternion(this.inverse.copy(car.orientation).invert())
        if (this.trace) {
            const body = captureBody(car)
            this.trace.record(this.traceBody ?? this.current.pose, body, clock.steps * dt, dt, finish)
            this.traceBody = body
        }

        clock.steps++
        this.dueMs = dueMs
        if (clock.playbackRate < 1 || clock.steps * viewHz % stepsPerSecond < viewHz) this.captureView()
    }

    private captureView() {
        const { car, clock } = this
        const spanSteps = clock.steps - this.current.poseStep
        if (!spanSteps) return

        const pose = capturePose(car, this.lastCommand, this.traceBody)
        this.previous = this.current
        this.current = { poseStep: clock.steps, pose }
        this.chase.push({
            spanSteps,
            orientation: pose.orientation, height: pose.position[1],
            velocity: car.linear.toArray(), acceleration: -this.acceleration.z
        })
    }

    setAudioOutput(port: MessagePort | undefined) {
        this.playbackSignals.setOutput(port)
    }

    takeDisplay(diagnostics: boolean, measureGaps = diagnostics): Display {
        const { clock, car } = this
        if (clock.paused || this.finished) this.captureView()

        const data: Display = {
            replayElectronics: this.mode === 'replay' ? normalizeElectronics(car.setup) : undefined,
            pair: this.pair?.display(),
            group: this.group?.display(measureGaps),
            previous: this.previous,
            current: {
                step: clock.steps, dueMs: this.dueMs, steering: this.steering,
                poseStep: this.current.poseStep, pose: this.current.pose
            },
            playbackRate: clock.playbackRate,
            completedLap: this.trace?.takeCompleted(),
            distance: this.distance, results: this.timer?.takeResults(),
            timing: this.timer?.snapshot(clock.steps * dt),
            acceleration: this.acceleration.toArray(), stepMs: clock.stepMs, lagMs: clock.lag(nowMs()),
            recordedSteps: this.recording.steps,
            instruments: captureInstruments(car, this.lastCommand?.handbrake ?? 0, diagnostics),
            ...this.playbackSignals.take(), chase: this.chase
        }
        if (car.steeringTorque) {
            data.steeringNm = car.steeringTorque.totalNm
            data.steeringInputMs = this.controls.timeMs
            if (this.controls.liveForce) data.forceDetails = {
                left: captureForceContact(car.wheels[0], car.steeringTorque.left),
                right: captureForceContact(car.wheels[1], car.steeringTorque.right),
                rearSlipRad: [car.wheels[2].slipAngle, car.wheels[3].slipAngle],
                rearUtilization: [car.wheels[2].appliedUtilization, car.wheels[3].appliedUtilization],
                speedMps: car.speed, yawRadPerSec: car.angular.y, lateralMps2: this.acceleration.x,
                axis: this.controls.axis,
            }
        }
        this.chase = []
        return data
    }
}
