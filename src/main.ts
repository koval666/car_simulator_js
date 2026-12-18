import { createMixer } from './mixer'
import { Sound } from './sound'
import { createTrials, Measurement, Trial } from './trials'
import { startLane } from './lanes'
import { createGarage } from './garage'
import { defaultSetup } from './setup'
import { createTorqueMonitor } from './torqueMonitor'
import { setupFfbLab } from './ffbLab'
import { createWheelInput } from './wheelInput'
import { setupHidPanel } from './hidPanel'
import { Quaternion, Vector3 } from 'three'
import { createTouch } from './touch'
import { TiltPanel } from './tiltPanel'
import { Keyboard, DriverAssists } from './driver'
import { Recording, Replay, type Run } from './recording'
import { maneuvers } from './maneuvers'
import { SimulationClock } from './clock'
import { createPose, PoseHistory } from './poses'
import { coupe, sprungCenter } from './coupe'
import { Dynamics } from './dynamics'
import { updateInstruments } from './instruments'
import { createStand } from './scene'
import { modelFailureReason } from './gr86'
import { createModelLoading, type ModelPart } from './modelLoading'
import {
    initialPosition, loadTsukuba, preparingScene, setupTrackChoice, tsukubaSelected, type StartPosition
} from './trackLoader'
import { TrackSurface } from './trackSurface'
import { createTrackScene } from './trackScene'

async function prepareTrack() {
    const data = await loadTsukuba()
    const surface = new TrackSurface(data.surface, data.manifest.materials, data.walls)
    await preparingScene()
    const view = createTrackScene(data.scene, data.walls, surface)
    const { id, physicsVersion, start, gridStart } = data.manifest
    const starts = {
        grid: { id, physicsVersion, start: gridStart },
        hairpin: { id, physicsVersion, start }
    }
    return { starts, surface, view }
}

let freeTrack = tsukubaSelected ? await prepareTrack() : undefined
let startPosition: StartPosition = initialPosition

const element = (id: string) => document.getElementById(id)!
const canvas = document.querySelector('canvas')!
const sound = new Sound()
const stand = createStand(canvas)
const modelLoading = createModelLoading()
const start = element('start')
const mixer = createMixer(sound)
const startScreen = document.querySelector<HTMLDialogElement>('#start-screen')!
const replayError = document.querySelector<HTMLDialogElement>('#replay-error')!
const trials = createTrials()
let measurement: Measurement | undefined
const garage = createGarage()
let setup = defaultSetup
garage.display(setup)
let car: Dynamics
const sample = createPose()
const displayPose = createPose()
function capture(steering = 0, brake = 0) {
    sample.steering = steering
    sample.brake = brake
    sample.rpm = car.drive.omega * 30 / Math.PI
    sample.orientation.copy(car.orientation)
    sample.position.fromArray(sprungCenter).negate().applyQuaternion(car.orientation).add(car.center)
    for (const w of car.wheels) {
        const wheel = sample.wheels[w.index]
        wheel.camber = w.camber
        wheel.travel = w.travel
        wheel.load = w.load
        wheel.normalX = w.patch.normal.x
        wheel.normalY = w.patch.normal.y
        wheel.normalZ = w.patch.normal.z
        wheel.pressureY = w.patch.pressureCenter.y
        wheel.pressureX = w.patch.pressureCenter.x
        wheel.pressureZ = w.patch.pressureCenter.z
        wheel.steer = w.steer
        wheel.spin = w.spin
        wheel.fx = w.fx
        wheel.fy = w.fy
    }
    return sample
}

const snapshots = new PoseHistory(sample)
function ffbRestriction() {
    if (document.hidden || !document.hasFocus()) return 'Страница неактивна'
    if (document.querySelector('dialog[open]')) return 'Закройте диалог'
    if (replay || measurement) return 'Повтор или испытание'
    if (clock.paused) return 'Заезд приостановлен'
    if (!wheelEnabled || !wheel.steeringConfirmed) return 'Назначьте и подтвердите ось руля'
    if (clock.lagMs > 40) return 'Отставание физики'
}

const torque = createTorqueMonitor(ffbRestriction)
const ffbLab = setupFfbLab()
element('audio').addEventListener('click', () => torque.stop('Настройки звука'))
document.querySelector('aside')!.append(torque.panel)
const wheel = createWheelInput()
element('assignments').append(wheel.panel)
setupHidPanel()
const dialog = document.querySelector<HTMLDialogElement>('#calibration')!
const useWheel = document.querySelector<HTMLButtonElement>('#use-wheel')!
let wheelEnabled = false
const keys = new Keyboard()
const legend = document.querySelector('.legend')!
const assistOptions = legend.querySelector('.options')!
const touch = createTouch()
document.querySelector('section')!.append(touch.panel)
const tilt = new TiltPanel(pauseForInterruption, () => touch.setTilt(tilt.active))
let tiltSteering = 0
let touchEnabled = matchMedia('(pointer: coarse)').matches
function clearInput() {
    assists.cancelEngineStart()
    wheel.clear()
    keys.clear()
    touch.clear()
    tilt.reset()
    tiltSteering = 0
}

function updateInput() {
    torque.stop('Смена ввода')
    clearInput()
    const useTouch = touchEnabled && !replay
    if (!useTouch) {
        tilt.disable()
        touch.setTilt(false)
    }
    touch.panel.hidden = !useTouch
    const optionsContainer = touchEnabled ? touch.layout : legend
    if (assistOptions.parentElement !== optionsContainer) optionsContainer.prepend(assistOptions)

    document.querySelector('main')!.classList.toggle('touch-mode', touchEnabled)
    element('wheel').classList.toggle('active',wheelEnabled)
    element('touch').classList.toggle('active', touchEnabled)
}
element('touch').onclick = () => {
    wheelEnabled = false
    touchEnabled = !touchEnabled
    updateInput()
}
element('wheel').onclick = () => {
    pause()
    dialog.showModal()
    dialog.scrollTop = 0
}
element('close-wheel').onclick = () => dialog.close()
dialog.addEventListener('close', wheel.clear)
function selectWheel(enabled: boolean) {
    wheelEnabled = enabled
    touchEnabled = false
    updateInput()
    dialog.close()
}
useWheel.onclick = () => {
    if (wheel.connected) selectWheel(true)
}
element('use-keys').onclick = () => selectWheel(false)

let appliedSteering = 0

function sampleInput(dt: number, remainingSteps: number) {
    const gear = car.drive.gear
    if (touchEnabled) {
        const input = touch.sample(gear)
        if (tilt.active) {
            tiltSteering = tilt.sample(dt)
            input.steering = tiltSteering
        }
        return input
    }

    const keyboard = keys.sample(dt, gear, car.speed)
    if (!wheelEnabled) return keyboard
    const input = wheel.sample(gear, appliedSteering, remainingSteps)
    return { ...input, requested: keyboard.requested ?? input.requested, handbrake: keyboard.handbrake }
}

let assists = new DriverAssists()
let recording: Recording
let replay: Replay | undefined
updateInput()
const acceleration = new Vector3()
const inverse = new Quaternion()
let handbrake = 0
const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
const autoShift = document.querySelector<HTMLInputElement>('#shift')!
const assistSettingsKey = 'car-simulator.assists.v1'

function restoreAssistSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(assistSettingsKey) ?? '{}')
        if (typeof saved?.autoClutch === 'boolean') autoClutch.checked = saved.autoClutch
        if (typeof saved?.autoShift === 'boolean') autoShift.checked = saved.autoShift
    } catch {}
}

function saveAssistSettings() {
    try {
        localStorage.setItem(assistSettingsKey, JSON.stringify({
            autoClutch: autoClutch.checked,
            autoShift: autoShift.checked,
        }))
    } catch {}
}

restoreAssistSettings()
autoClutch.addEventListener('change', saveAssistSettings)
autoShift.addEventListener('change', saveAssistSettings)

const clock = new SimulationClock((dt, stepInBatch, count) => {
    assists.autoClutch = autoClutch.checked
    assists.autoShift = autoShift.checked
    const command = replay ? replay.command(clock.steps)
        : assists.command(dt, sampleInput(dt, count - stepInBatch), car)
    if (!replay) recording.append(command)
    handbrake = command.handbrake
    appliedSteering = command.steering
    acceleration.copy(car.linear)
    car.step(dt, command)
    sound.step(car, dt)
    measurement?.sample(car, clock.steps)
    torque.sample(car, command.steering, wheelEnabled && !replay ? wheel.steering : null, stepInBatch === 0)
    acceleration.sub(car.linear).multiplyScalar(-1 / dt).applyQuaternion(inverse.copy(car.orientation).invert())
    snapshots.push(capture(command.steering, command.brake))
    stand.stepChase(sample, car.linear, -acceleration.z, dt)
})
const views = ['chase', 'driver', 'orbit', 'plan', 'side']
let diagnostics = false
document.querySelector('main')!.classList.add('clean')
stand.setDiagnostics(false)
const full = element('fullscreen')
function updateScreen() {
    full.textContent = document.fullscreenElement ? 'В окно' : 'На весь экран'
}
full.hidden = !document.fullscreenEnabled
document.addEventListener('fullscreenchange', updateScreen)
full.onclick = async () => {
    try {
        if (document.fullscreenElement) await document.exitFullscreen()
        else await document.documentElement.requestFullscreen()
    } catch {
        updateScreen()
        full.title = 'Браузер отклонил переключение экрана'
    }
}
element('diagnostics').onclick = () => {
    diagnostics = !diagnostics
    document.querySelector('main')!.classList.toggle('clean', !diagnostics)
    element('diagnostics').classList.toggle('active', diagnostics)
    stand.setDiagnostics(diagnostics)
}

let activeView = 'chase'
let waitingForInterior = false
let loadingModel = false

function cancelInteriorView() {
    if (!waitingForInterior) return
    waitingForInterior = false
    modelLoading.panel.hidden = true
}

function requestView(view: string) {
    if (view === 'driver' && stand.needsInterior()) {
        waitingForInterior = true
        if (loadingModel) modelLoading.panel.hidden = false
        else void loadModel('interior')
        return
    }

    cancelInteriorView()
    activeView = view
    stand.setView(view)
    for (const id of views) element(id).classList.toggle('active', id === view)
}

async function loadModel(part: ModelPart, refresh = false) {
    if (loadingModel) return
    loadingModel = true
    const report = modelLoading.start(part)
    try {
        if (part === 'exterior') await stand.loadExterior(report, refresh)
        else await stand.loadInterior(report, refresh)
    } catch (error) {
        console.error('Не удалось загрузить GR86', part, error)
        if (part === 'interior' && !waitingForInterior) return
        modelLoading.fail(part, modelFailureReason(error), startScreen.open, () => loadModel(part, true))
        return
    } finally {
        loadingModel = false
    }

    modelLoading.panel.hidden = true
    if (part === 'interior') {
        if (waitingForInterior) requestView('driver')
    } else if (startScreen.open) {
        render(performance.now())
        start.hidden = false
        start.focus()
    } else if (activeView === 'driver') {
        requestView('driver')
    }
}

for (const id of views) element(id).onclick = () => requestView(id)
requestView('chase')
canvas.onpointerdown = () => {
    for (const id of ['side','orbit']) element(id).classList.remove('active')
}

const mm = (value: number) => Math.round(value * 1000)
const dimensions = `· База ${mm(coupe.wheelbase)} мм · Колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`

const starter = document.querySelector<HTMLButtonElement>('#starter')!
function requestEngineStart() {
    if (!clock.paused && !replay && car.drive.canStartEngine) assists.requestEngineStart()
}
starter.onclick = requestEngineStart

function displayClock() {
    starter.hidden = clock.paused || !!replay || !car.drive.stalled
    starter.disabled = !car.drive.canStartEngine
    element('resume').hidden = !clock.paused || !!finished()
    element('pause').textContent = finished() ? 'Ещё раз' : clock.paused ? 'Продолжить' : 'Пауза'
    element('status').textContent = (replay ? 'ПОВТОР' : 'ЗАПИСЬ') + (clock.paused ? ' · ПАУЗА' : ' · 360 ГЦ')
    replayButton.disabled = !recording.steps
    element('reset').textContent = replay ? 'За руль' : 'Сброс'
    autoClutch.disabled = autoShift.disabled = !!replay
    element('timer').textContent = clock.seconds.toFixed(3) + ' с'
    element('counter').textContent = 'Шаги ' + clock.steps
    document.querySelector('output')!.textContent = [
        Math.round(clock.fps) + ' FPS',
        'Шаг стенда ' + clock.stepMs.toFixed(3) + ' мс',
        'Отставание ' + clock.lagMs.toFixed(1) + ' мс'
    ].join('\n')
}

function pause() {
    torque.stop('Пауза')
    clearInput()
    clock.pause()
    sound.pause(true)
    displayClock()
}

function pauseForInterruption() {
    resumeOnClose = false
    pause()
}

function resume() {
    if (clock.paused && !document.hidden && document.hasFocus() && !dialog.open && !tilt.opened) {
        clock.togglePause()
    }
}

function finished() {
    return replay && clock.steps >= replay.run.steps
}

function togglePause() {
    if (finished()) play(replay!.run)
    else if (clock.paused) resume()
    else pause()
}

function restart(roll = 0, lift = 0) {
    cancelInteriorView()
    updateInput()
    assists = new DriverAssists()
    acceleration.setScalar(0)
    handbrake = 0
    appliedSteering = 0
    const run = replay?.run
    const free = !run || run instanceof Recording
    const track = free ? freeTrack : undefined
    const parking = !track && (free || run instanceof Trial)
    const active = replay?.setup ?? setup
    garage.display(active)
    const friction = run?.surface === 'split' ? (x: number) => x < 0 ? .25 : 1
        : run?.surface === 'slippery' ? () => .45 : undefined
    stand.setArea(track?.view ?? (parking ? 'parking' : 'grid'), run?.surface)
    const title = startPosition === 'grid' ? 'TSUKUBA · ПОЛНЫЙ КРУГ' : 'TSUKUBA · ПЕРВАЯ ШПИЛЬКА'
    element('site').textContent = track ? title : parking ? 'ПАРКОВКА · 120 × 120 М' : 'СЕТКА · 1 М'
    element('size').textContent = (track ? 'Tsukuba ' : parking ? 'Парковка ' : 'Сетка 1 м ') + dimensions

    const trackStart = track?.starts[startPosition]
    const start = trackStart?.start
    car = new Dynamics(roll, start?.y ?? lift, run instanceof Trial ? 0 : undefined, friction,
        track?.surface ?? parking, active)
    if (start) car.startRolling(start.x, start.z, start.yaw, 0)
    measurement = undefined
    document.querySelector<HTMLElement>('.keys')!.hidden = run instanceof Trial
    if (run instanceof Trial) {
        startLane(car, run.lane, run.speed)
        measurement = new Measurement(run)
        element('size').textContent = run.title
    }
    sound.reset()
    clock.reset()
    torque.reset(!run ? 'Свободный заезд' : run instanceof Recording ? 'Повтор'
        : run instanceof Trial ? run.title : 'name' in run ? String(run.name) : 'Манёвр')
    snapshots.reset(capture())
    stand.resetCamera(car.center)
    if (!replay) recording = new Recording(roll, lift, setup, trackStart)
}

function reset(roll = 0, lift = 0) {
    if (roll || lift || replay?.run instanceof Trial) freeTrack = undefined
    if (replay) resume()
    replay = undefined
    restart(roll, lift)
}

function play(run: Run) {
    if (!run.steps) return
    if (run instanceof Recording) {
        const reason = run.incompatibilityReason(freeTrack?.starts[startPosition])
        if (reason) {
            pause()
            replayError.querySelector('p')!.textContent = reason
            replayError.showModal()
            return
        }
    }

    replay = new Replay(run)
    if (run instanceof Recording) restart(run.roll, run.lift)
    else restart()
    resume()
}

const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
replayButton.onclick = () => play(recording)
const runs = document.querySelector<HTMLSelectElement>('#runs')!
maneuvers.forEach((run, i) => runs.add(new Option(run.name, String(i))))
runs.onchange = () => {
    play(maneuvers[Number(runs.value)])
    runs.value = ''
    runs.blur()
}

let resumeOnClose = false
element('open-ffb-lab').onclick = () => {
    resumeOnClose = !clock.paused
    pause()
    ffbLab.open()
}
ffbLab.dialog.onclose = () => {
    if (resumeOnClose) resume()
}
element('test-lanes').onclick = () => {
    resumeOnClose = !clock.paused
    pause()
    trials.open()
}
trials.dialog.onclose = () => {
    if (trials.dialog.returnValue === 'start') play(trials.read())
    else if (trials.dialog.returnValue === 'drive') reset()
    else if (resumeOnClose) resume()
}
element('setup').onclick = () => {
    resumeOnClose = !clock.paused
    pause()
    const preset = replay && !(replay.run instanceof Recording)
    element('apply-setup').textContent = preset ? 'Повторить манёвр' : 'Применить и начать заново'
    garage.open(replay?.setup ?? setup)
}
garage.dialog.onclose = () => {
    if (garage.dialog.returnValue === 'apply') {
        setup = garage.read()
        if (replay && !(replay.run instanceof Recording)) play(replay.run)
        else reset()
        resumeOnClose = true
    }
    if (resumeOnClose) resume()
}
element('pause').onclick = togglePause
element('resume').onclick = () => {
    if (clock.paused && !finished()) {
        resume()
        displayClock()
    }
}
element('step').onclick = () => {
    torque.stop('Пошаговый режим')
    if (!finished()) {
        sound.pause(true)
        clock.singleStep()
    }
}
element('reset').onclick = () => reset()
element('tilt').onclick = () => reset(Math.PI / 60)
element('drop').onclick = () => reset(0, .15)
startScreen.oncancel = event => event.preventDefault()
function startDriving() {
    mixer.start()
    startScreen.close()
    canvas.after(modelLoading.panel)
    resume()
}

start.onclick = startDriving
modelLoading.fallback.onclick = () => {
    modelLoading.fallback.hidden = true
    render(performance.now())
    startDriving()
}

window.addEventListener('keydown', event => {
    if (startScreen.open || replayError.open || tilt.opened || ffbLab.dialog.open) return
    if (mixer.dialog.open || dialog.open || trials.dialog.open || garage.dialog.open || event.ctrlKey || event.altKey || event.metaKey || event.target === runs) return
    const code = event.code
    if (code === 'Space' || code.startsWith('Arrow') || code === 'Backspace') event.preventDefault()
    if (event.repeat) return
    if (code === 'KeyP') togglePause()
    else if (code === 'KeyI') requestEngineStart()
    else if (code === 'KeyC') {
        cancelInteriorView()
        stand.toggleFixedCamera()
    } else if (code === 'Backspace') reset()
    else if (!replay && !touchEnabled) keys.press(code)
})
window.addEventListener('keyup', event => keys.release(event.code))
function interruptDriving() {
    pauseForInterruption()
    tilt.interrupt()
}

window.addEventListener('blur', interruptDriving)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) interruptDriving()
})

function render(nowMs: number) {
    const polling = dialog.open || wheelEnabled
    if (polling) {
        wheel.poll(!clock.paused && !replay)
        useWheel.disabled = !wheel.connected
        if (wheelEnabled && !wheel.connected) {
            torque.stop('Руль отключён')
            wheelEnabled = false
            pause()
            updateInput()
            if (garage.dialog.open) garage.dialog.close()
            if (!dialog.open) dialog.showModal()
        }
    }
    sound.pause(clock.paused)
    clock.frame(nowMs, replay ? replay.run.steps - clock.steps : Infinity)
    if (tilt.active) touch.showSteering(tiltSteering)
    if (!replay && freeTrack && car.center.y < freeTrack.surface.minimumHeight - 3) reset()
    if (finished() && !clock.paused) pause()
    if (measurement && finished() && !dialog.open && !garage.dialog.open && !trials.dialog.open) {
        resumeOnClose = false
        trials.open(measurement)
        measurement = undefined
    }
    displayClock()
    garage.indicate(car.absActive, car.tcActive)
    torque.frame(nowMs,polling,diagnostics)
    updateInstruments(car, acceleration, handbrake, diagnostics)
    snapshots.interpolate(displayPose, clock.alpha)
    const { camera, inside, fixed } = stand.draw(displayPose, clock.alpha)
    sound.view(camera, inside, fixed)
    requestAnimationFrame(render)
}

restart()
pause()
setupTrackChoice(position => {
    startPosition = position
    restart()
})
startScreen.showModal()
void loadModel('exterior')
