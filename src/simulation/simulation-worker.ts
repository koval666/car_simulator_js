import { Simulation } from './simulation'
import { BotHostLoad } from './botHostLoad'
import { forceHz, nowMs, stepsPerSecond } from './clock'
import { selectedVehicle } from '../vehicle/catalog'
import { maneuvers } from '../scenarios/maneuvers'
import type { Course } from '../world/tracks/course'
import { TrackSurface } from '../world/tracks/trackSurface'
import { createTorqueWorker } from '../ffb/torqueWorker'
import { packAudioFrames } from '../audio/protocol'
import type { FromSimulation, Input, Interruption, PackedDisplay, Response, ToSimulation } from './simulationProtocol'

const maxInterruptionMs = 250
const catchUpBudgetMs = 4
const maxPlaybackLagMs = 40
const fastPlaybackHz = 125
const channel = new MessageChannel()
const forcePeriodMs = 1000 / forceHz
const lateWindowMs = 100
const initialRetryMs = 250
const maxRetryMs = 2000
let lastLateMs = -Infinity
let retryAtMs = -Infinity
let retryMs = initialRetryMs
let deadlineMs = 0
let timer: ReturnType<typeof setTimeout> | undefined
let wake = 0
let generation = 0
let seq = 0
let request = 0
type Circuit = { id: string, version: string, surface: TrackSurface, course: Course }
let prepared: { generation: number, run: Simulation, circuit?: Circuit } | undefined
let track: Circuit | undefined
let simulation: Simulation | undefined
let lastInputMs = 0
const stepDurations = new Float64Array(stepsPerSecond)
let recordedSteps = 0
let roomSteps = 0
let roomBusyMs = 0
let roomLagMs = 0
let botHostLoad: BotHostLoad | undefined
let diagnostics = false
let requestContacts = false
let waitingForDisplay = false
let lastPublishedStep = 0
let lastCompletedMs = 0
let previousAckMs: number | undefined
let blockedStep: number | undefined

function send(response: Response<PackedDisplay>, target = generation) {
    const message: FromSimulation<PackedDisplay> = { ...response, generation: target, seq: ++seq, request, timeMs: nowMs() }
    self.postMessage(message)
}

function restriction() {
    if (!simulation || simulation.driverPaused) return 'Заезд приостановлен'
    if (simulation.replay) return 'Повтор или испытание'
    if (simulation.clock.lag(nowMs()) > 40) return 'Отставание физики'
}

let torque: ReturnType<typeof createTorqueWorker> | undefined

function updateWheelForceFeedback(run: Simulation, input: Input) {
    const enabled = input.steeringSource === 'wheel'
    if (enabled === !!torque) return

    run.car.setSteeringTorqueEnabled(enabled)
    if (enabled) {
        torque = createTorqueWorker(data => send({ type: 'torque', data }), restriction)
        torque.reset(run.title)
    } else {
        torque?.stop('Смена ввода')
        torque = undefined
        resetWakePolicy()
    }
}

function publish(run: Simulation) {
    lastPublishedStep = run.clock.steps
    waitingForDisplay = true
    const data = run.takeDisplay(diagnostics && (requestContacts || run.clock.paused), diagnostics)
    if (torque && run.controls.liveForce) data.forceTiming = { completedMs: lastCompletedMs, previousAckMs, blockedStep }
    blockedStep = undefined
    const signals = packAudioFrames(data.signals)
    send({ type: 'snapshots', data: { ...data, signals }, paused: run.driverPaused })
    requestContacts = false
}

function resetWakePolicy() {
    lastLateMs = retryAtMs = -Infinity
    retryMs = initialRetryMs
}

function observeWake(now: number) {
    if (!torque?.active) return resetWakePolicy()
    const lateMs = now - deadlineMs
    if (now < retryAtMs || lateMs < forcePeriodMs / 2) return

    const failedRetry = now - retryAtMs < lateWindowMs
    if (failedRetry || now - lastLateMs < lateWindowMs || lateMs >= 2 * forcePeriodMs) {
        retryMs = failedRetry ? Math.min(maxRetryMs, retryMs * 2) : initialRetryMs
        retryAtMs = now + retryMs
    }
    lastLateMs = now
}

function cancelWake() {
    clearTimeout(timer)
    timer = undefined
    wake++
}

function pause(run: Simulation, cause?: Interruption | 'menu') {
    const multiplayer = run.multiplayer
    const interruption = cause === 'menu' ? undefined : cause
    run.interruptRoomLap(interruption ? 'Прерван расчёт' : 'Пауза')
    torque?.stop(interruption?.reason ?? 'Пауза')

    let adjustment: -1 | undefined
    if (run.group?.hostsBots && !run.driverPaused) {
        botHostLoad ??= new BotHostLoad()
        adjustment = botHostLoad.recordPause(!!interruption)
    }

    if (cause === 'menu' && multiplayer && !run.clock.paused) {
        multiplayer.suspendContacts()
        run.controls.startMenuBraking()
    } else {
        cancelWake()
        resetWakePolicy()
        run.clock.paused = true
        multiplayer?.stop()
        run.group?.serveGuests(nowMs())
        run.controls.clear()
    }
    publish(run)
    send({ type: 'state', paused: true, interruption })
    // Состав для статистики остановки нужен до снятия бота.
    if (adjustment) send({ type: 'adjustBots', delta: adjustment })
}

function resetRoomPerformance() {
    roomSteps = roomBusyMs = roomLagMs = 0
}

function reportRoomPerformance(stopLagMs?: number) {
    const budgetMs = roomSteps * 1000 / stepsPerSecond
    const load = budgetMs ? Math.min(1, roomBusyMs / budgetMs) : 1
    const lagMs = stopLagMs ?? roomLagMs / roomSteps
    send({ type: 'roomPerformance', sample: { load, lagMs, stops: stopLagMs === undefined ? 0 : 1 } })
    resetRoomPerformance()
}

function interrupt(run: Simulation, cause: Interruption['cause'], detectedMs: number) {
    const stepCount = Math.min(recordedSteps, stepDurations.length)
    let totalMs = 0
    for (let i = 0; i < stepCount; i++) totalMs += stepDurations[i]

    const lagMs = run.clock.lag(detectedMs)
    if (run.inRoom && !run.driverPaused && cause === 'lag') reportRoomPerformance(lagMs)

    pause(run, {
        cause, reason: cause === 'lag' ? 'Симуляция не успевает за временем' : 'Прервано обновление ввода',
        stepCount, avgStepMs: stepCount ? totalMs / stepCount : undefined,
        detectedMs, lastInputMs, inputAgeMs: detectedMs - lastInputMs,
        lagMs, thresholdMs: maxInterruptionMs,
        wheels: run.countOutsideWheels()
    })
}

function step(run: Simulation, dueMs: number, first: boolean) {
    const startedMs = nowMs()
    run.step(dueMs)
    const completedMs = nowMs()
    if (torque) lastCompletedMs = completedMs
    const { clock, controls } = run
    const lagMs = clock.lag(completedMs)
    clock.stepMs = completedMs - startedMs
    stepDurations[recordedSteps++ % stepDurations.length] = clock.stepMs
    torque?.sample(run.car, run.steering, controls.axis, {
        step: clock.steps, dueMs, startedMs, completedMs,
        inputMs: run.replay ? lastInputMs : controls.timeMs, lagMs, first
    })

    if (run.inRoom && !run.driverPaused) {
        roomBusyMs += clock.stepMs
        roomLagMs += lagMs
        if (++roomSteps === stepsPerSecond) reportRoomPerformance()
    }

    if (run.group?.hostsBots && !run.driverPaused && lagMs <= maxInterruptionMs) {
        botHostLoad ??= new BotHostLoad()
        const delta = botHostLoad.recordStep(lagMs, completedMs - lastInputMs)
        if (delta) send({ type: 'adjustBots', delta })
    }
}

function checkEnd(run: Simulation) {
    if (run.finished) {
        pause(run)
        send({ type: 'finished', result: run.result() })
        return true
    }
    if (run.fallen) {
        const continueDriving = !run.controls.inMenu
        pause(run)
        send({ type: 'reset', continueDriving })
        return true
    }
    return false
}

function tick() {
    const run = simulation
    if (!run || run.clock.paused) return
    const clock = run.clock
    const start = nowMs()
    const rate = clock.playbackRate
    if (rate > 1) clock.limitLag(start, maxPlaybackLagMs)
    else if (clock.lag(start) > maxInterruptionMs) return interrupt(run, 'lag', start)
    if (start - lastInputMs > maxInterruptionMs) return interrupt(run, 'input', start)

    if (torque) observeWake(start)
    const before = clock.steps
    let now = start
    while (clock.pending(now) && now - start < catchUpBudgetMs) {
        step(run, clock.deadline(clock.steps + 1), clock.steps === before)
        if (checkEnd(run)) return
        now = nowMs()
    }
    torque?.tick(now, clock.lag(now), now < retryAtMs)
    const batch = rate > 1 ? Math.ceil(stepsPerSecond * rate / fastPlaybackHz) : rate < 1 ? 1 : 2
    deadlineMs = clock.deadline(clock.steps + batch - clock.steps % batch)
    const delay = deadlineMs - nowMs()
    const token = ++wake
    if (delay < 1 || (torque?.active && now < retryAtMs)) {
        channel.port2.postMessage(token)
    } else {
        // Повторное планирование из таймера ограничивает минимальную задержку браузера четырьмя миллисекундами.
        timer = setTimeout(() => channel.port2.postMessage(token), Math.floor(delay))
    }
    if (clock.steps - lastPublishedStep >= batch) {
        if (waitingForDisplay) {
            if (torque) blockedStep ??= clock.steps
            return
        }
        // Даём подтверждению величины запустить виртуальный эффект до упаковки кадра.
        if (torque?.active) queueMicrotask(() => publish(run))
        else publish(run)
    }
}

function wakeUp(token: number) {
    if (token !== wake) return
    timer = undefined
    if (torque?.active && nowMs() < Math.min(retryAtMs, deadlineMs)) {
        channel.port2.postMessage(token)
        return
    }
    tick()
}

channel.port1.onmessage = event => wakeUp(event.data)

function checkDeadline(run: Simulation) {
    if (!torque?.active || run.clock.paused) return
    if (nowMs() < deadlineMs) return
    cancelWake()
    tick()
}

function prepare(message: Extract<ToSimulation, { type: 'prepare' }>) {
    const { selection, generation: target, geometry } = message
    if (selection.mode.kind === 'replay') {
        const recording = simulation?.recording
        const reason = recording?.steps ? recording.incompatibilityReason(selection.track) : 'Нет записи для повтора.'
        if (reason) return send({ type: 'error', reason }, target)
    }
    let circuit: Circuit | undefined
    if (selection.track) {
        const { id, physicsVersion: version } = selection.track
        if (track?.id === id && track.version === version) circuit = track
        else if (geometry) {
            const surface = new TrackSurface(geometry.surface, geometry.materials, geometry.walls, geometry.kerbs, geometry.multiLevel)
            circuit = { id, version, surface, course: geometry.course }
        } else return send({ type: 'error', reason: 'Нет данных трассы.' }, target)
    }

    const { mode } = selection
    if (generation === 0 && mode.kind === 'drive' && (!mode.multiplayer || 'limit' in mode.multiplayer)) {
        // На слабых телефонах первые шаги до оптимизации JS исчерпывают запас времени ещё на старте.
        const warmup = new Simulation(selection, undefined, circuit, { generation: 1, send() {} })
        if (warmup.group?.hostsBots) warmup.group.link(1, true, 0, 0, { index: 0 })
        for (let step = 1; step <= 2 * stepsPerSecond; step++) warmup.step(warmup.clock.deadline(step))
    }

    const run = new Simulation(selection, simulation?.recording, circuit, {
        generation: (simulation?.multiplayer?.generation ?? 0) + 1, send,
    })
    prepared = { generation: target, run, circuit }
    send({ type: 'prepared' }, target)
}

function commit(target: number) {
    if (prepared?.generation !== target) return
    const { run, circuit } = prepared
    prepared = undefined
    cancelWake()
    if (circuit) track = circuit
    generation = target
    simulation?.setAudioOutput(undefined)
    torque?.stop('Сброс')
    torque = undefined
    resetWakePolicy()
    simulation = run
    waitingForDisplay = false
    lastPublishedStep = 0
    previousAckMs = blockedStep = undefined
    lastCompletedMs = 0
    lastInputMs = 0
    recordedSteps = 0
    resetRoomPerformance()
    botHostLoad = undefined
    send({
        type: 'ready', title: run.title, setup: run.car.setup, surface: run.replay?.run.surface,
        data: run.takeDisplay(diagnostics)
    })
}

send({ type: 'maneuvers', vehicleId: selectedVehicle.id, names: maneuvers.map(item => item.name) })

self.onmessage = ({ data: message }: MessageEvent<ToSimulation>) => {
    if (message.seq <= request) return
    request = message.seq
    if (message.type === 'prepare') {
        try {
            prepare(message)
        } catch (error) {
            send({ type: 'error', reason: String(error) }, message.generation)
        }
        return
    }
    if (message.type === 'cancel') {
        if (prepared?.generation === message.generation) prepared = undefined
        return
    }
    if (message.type === 'commit') return commit(message.generation)
    const run = simulation
    if (!run || message.generation !== generation) return
    switch (message.type) {
        case 'audio':
            run.setAudioOutput(message.port)
            break
        case 'attachRoom':
            if (!track || run.multiplayer || run.replay) return
            run.attachRoom(message.slot, message.limit, track, send)
            resetRoomPerformance()
            if (run.clock.paused) run.group?.stop()
            publish(run)
            break
        case 'lapInterrupted':
            run.interruptRoomLap('Потеря связи')
            if (run.clock.paused) publish(run)
            break
        case 'groupLink':
            if (run.clock.paused) run.group?.stop()
            if (run.group?.link(message.peer, message.connected, message.offsetMs, message.host, message.bot, message.epoch)) {
                resetRoomPerformance()
                if (message.release) send({ type: 'hostReleased', release: message.release })
            }
            if (!run.group?.hostsBots) botHostLoad = undefined
            break
        case 'groupSnapshot':
            run.group?.receive(message.snapshot)
            if (run.clock.paused) run.group?.serveGuests(nowMs())
            break
        case 'groupEvent':
            run.group?.receiveEvent(message.event, message.epoch)
            break
        case 'pairLink':
            run.pair?.link(message.connected, message.offsetMs)
            break
        case 'pairSnapshot':
            run.pair?.receive(message.snapshot)
            break
        case 'pairEvent':
            run.pair?.receiveEvent(message.event)
            break
        case 'electronics':
            run.queueElectronics(message)
            break
        case 'playbackRate':
            if (run.replay?.run !== run.recording || !(message.rate >= .1 && message.rate <= 16)) return
            run.clock.setPlaybackRate(message.rate, nowMs())
            if (!run.clock.paused) {
                cancelWake()
                tick()
            }
            break
        case 'received':
            if (torque) previousAckMs = nowMs()
            waitingForDisplay = false
            break
        case 'input': {
            const data = message.data
            lastInputMs = message.timeMs
            updateWheelForceFeedback(run, data)
            torque?.input(data.restriction, lastInputMs, true)
            if (!run.replay && !run.driverPaused) run.controls.queue.push(message)
            requestContacts = data.diagnostics
            if (diagnostics !== data.diagnostics) {
                diagnostics = data.diagnostics
                if (run.clock.paused) publish(run)
            }
            break
        }
        case 'button':
            if (!run.replay && !run.driverPaused) run.controls.queue.push(message)
            break
        case 'pause':
            pause(run, message.menu ? 'menu' : undefined)
            break
        case 'stop':
            cancelWake()
            resetWakePolicy()
            torque?.stop('Заезд завершён')
            torque = undefined
            run.setAudioOutput(undefined)
            simulation = undefined
            track = undefined
            return
        case 'resume':
            if (run.finished || !run.driverPaused) return
            updateWheelForceFeedback(run, message.data)
            recordedSteps = 0
            resetRoomPerformance()
            if (run.controls.inMenu) run.controls.clear()
            run.multiplayer?.resume()
            if (!run.replay) run.controls.queue.push(message)
            lastInputMs = message.timeMs
            send({ type: 'state', paused: false })
            if (run.clock.paused) {
                run.clock.resume(nowMs())
                tick()
            }
            break
        case 'singleStep':
            if (run.finished || run.multiplayer) return
            updateWheelForceFeedback(run, message.data)
            cancelWake()
            resetWakePolicy()
            run.clock.paused = true
            torque?.stop('Пошаговый режим')
            if (!run.replay) run.controls.queue.push(message)
            step(run, nowMs(), true)
            run.controls.clear()
            if (!checkEnd(run)) {
                publish(run)
                send({ type: 'state', paused: true })
            }
            break
        case 'torque':
            if (!torque) return
            if (message.data.type === 'frame' && torque.active) {
                checkDeadline(run)
                queueMicrotask(() => torque?.handle(message.data))
                return
            }
            torque.handle(message.data)
            if (!torque.active) resetWakePolicy()
            return
    }
    checkDeadline(run)
}
