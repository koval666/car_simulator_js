import { TimeAttack } from './scenarios/timeAttack'
import { createMixer } from './ui/mixer'
import { recordDrivingInterval, recordFirstTrackLoad, recordGameEvent } from './app/analytics'
import { Sound } from './audio/sound'
import { createTrials, type TrialReport } from './scenarios/trials'
import { createGarage } from './ui/garage'
import { defaultSetup } from './vehicle/setup'
import { createTorqueMonitor } from './ui/diagnostics/torqueMonitor'
import { setupFfbLab } from './ui/diagnostics/ffbLab'
import { setupLiveForcePanel } from './ui/diagnostics/liveForcePanel'
import { isPulse } from './ffb/liveForce'
import { createWheelSettings } from './ui/controls/wheelSettings'
import { setupHidPanel } from './ui/diagnostics/hidPanel'
import { Vector3 } from 'three'
import { createTouch } from './ui/controls/touch'
import { TiltPanel } from './ui/controls/tiltPanel'
import { dt, nowMs, stepsPerSecond } from './simulation/clock'
import { createPose, PoseHistory } from './rendering/poses'
import { coupe } from './vehicle/coupe'
import SimulationWorker from './simulation/simulation-worker?worker'
import type { Display, FromSimulation, Input, Mode, Request, ToSimulation } from './simulation/simulationProtocol'
import { restorePose } from './simulation/telemetry'
import { showCockpit, updateDiagnostics, updateInstruments } from './ui/instruments'
import { createStand } from './rendering/scene'
import { modelFailureReason } from './rendering/vehicle/gr86'
import { createModelLoading, type ModelPart } from './ui/modelLoading'
import { changeQuality, prepareArea } from './app/trackLoader'
import { LapPanel } from './ui/lapPanel'
import { displayTrackButton, initialChoice, locationName, requestTrackChoice, savePosition, saveQuality } from './ui/tracks/trackMenu'

const choice = initialChoice()
const parkingArea = { position: 'parking' as const, track: undefined, quality: choice.quality }

const element = (id: string) => document.getElementById(id)!
const canvas = document.querySelector('canvas')!
const scene = document.querySelector('section')!
const sound = new Sound()
const stand = createStand(canvas)
const timeAttack = new TimeAttack()
type Area = NonNullable<Awaited<ReturnType<typeof prepareArea>>>
let area: Area = parkingArea
const modelLoading = createModelLoading()
const start = document.querySelector<HTMLButtonElement>('#start')!
const mixer = createMixer(sound)
const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
const replayError = document.querySelector<HTMLDialogElement>('#replay-error')!
const trials = createTrials()
const garage = createGarage(page => {
    stand.showroom.inspect(page === 'diff' ? 'rear' : page === 'tires' ? 'wheel' : 'body')
})
let nextSetup = defaultSetup
let activeSetup = nextSetup
garage.display(nextSetup)
let worker: Worker
let preparing = false
let interrupted = false
let generation = 0
let nextGeneration = 0
let model: 'full' | 'fallback' = 'full'
let pending: {
    generation: number
    area: Area
    mode: Mode
    resume: boolean
    committed: boolean
    fromMenu: boolean
} | undefined
let cachedTrack: { id: string, physicsVersion: string } | undefined
let seq = 0
let receivedSeq = 0
let stateRequest = 0
let failed = false
let mode: Mode = { kind: 'drive' }
let finished = false
let report: TrialReport | undefined
let frame: Display | undefined
let contactFrame: Display | undefined
let current = createPose()
const snapshots = new PoseHistory(current)
const displayPose = createPose()
let paused = true
let starting = false
let fps = 0
let frames = 0
let fpsStart = performance.now()

function send(request: Request, target = generation) {
    if (failed) return seq
    const message: ToSimulation = { ...request, generation: target, seq: ++seq, timeMs: nowMs() }
    worker.postMessage(message)
    return seq
}

function ffbRestriction(): string | undefined {
    if (document.hidden || !document.hasFocus()) return 'Страница неактивна'
    if (document.querySelector('dialog[open]')) return 'Закройте диалог'
    if (mode.kind !== 'drive') return 'Повтор или испытание'
    if (paused || pending) return 'Заезд приостановлен'
    if (!wheelEnabled || !wheel.steeringConfirmed) return 'Назначьте и подтвердите ось руля'
}

const torque = createTorqueMonitor(ffbRestriction, data => send({ type: 'torque', data }))
const ffbLab = setupFfbLab(torque.readSignal)
element('audio').addEventListener('click', () => {
    liveForce.stop('Настройки звука')
    torque.stop('Настройки звука')
})
document.querySelector('aside')!.append(torque.panel)
const wheelSettings = createWheelSettings(() => {
    if (!wheelEnabled) return
    liveForce.stop('Состав устройств изменился')
    torque.stop('Состав устройств изменился')
})
const wheel = wheelSettings.input
const liveForce = setupLiveForcePanel(forceMode => {
    if (document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return 'Окно игры неактивно'
    if (pending || failed || mode.kind !== 'drive') return 'Нужен свободный заезд'
    if (isPulse(forceMode)) return paused ? undefined : 'Для импульса поставьте игру на паузу'
    if (paused) return 'Продолжите заезд'
    if (!wheelEnabled || !wheel.simucubeSteering) return 'Назначьте A0 Simucube 2 Pro и включите руль'
    return ffbRestriction()
})
element('assignments').append(wheelSettings.panel)
setupHidPanel(wheel.startProfileObservation)
const dialog = document.querySelector<HTMLDialogElement>('#calibration')!
const useWheel = document.querySelector<HTMLButtonElement>('#use-wheel')!
let wheelEnabled = false
const openAssists = document.querySelector<HTMLButtonElement>('#open-assists')!
const touch = createTouch(button, () => tilt.requestCalibration())
scene.append(touch.panel)
const tilt = new TiltPanel(() => frame?.instruments.speed ?? 0, pauseForInterruption, finger => {
    if (finger || tilt.active) {
        wheelEnabled = false
        touchEnabled = true
    }
    updateInput()
})
let touchEnabled = matchMedia('(pointer: coarse)').matches
function clearInput() {
    wheelSettings.clear()
    touch.clear()
}

function updateInput() {
    liveForce.stop('Смена ввода')
    torque.stop('Смена ввода')
    clearInput()
    const useTouch = touchEnabled && mode.kind === 'drive'
    if (!touchEnabled) tilt.disable()
    touch.setTilt(tilt.active)
    touch.panel.hidden = !useTouch
    element('tilt-steering').classList.toggle('active', tilt.active)
    element('keyboard').classList.toggle('active', !wheelEnabled && !touchEnabled)
    element('touch-help').hidden = !touchEnabled
    element('touch-options').hidden = !touchEnabled
    element('steering-option').hidden = wheelEnabled
    element('gyro-option').hidden = wheelEnabled

    document.querySelector('main')!.classList.toggle('touch-mode', useTouch)
    element('wheel').classList.toggle('active', wheelEnabled)
    element('touch').classList.toggle('active', touchEnabled && !tilt.active)
    if (settings.open) describeSettings()
}
element('touch-options').onclick = () => {
    pauseForInterruption()
    document.querySelector<HTMLDialogElement>('#touch-settings')!.showModal()
}
element('tilt-steering').onclick = () => tilt.requestCalibration()
element('keyboard').onclick = () => selectWheel(false)
element('touch').onclick = () => {
    tilt.disable()
    wheelEnabled = false
    touchEnabled = true
    updateInput()
}
element('wheel').onclick = () => {
    pause()
    dialog.showModal()
    dialog.scrollTop = 0
}
element('close-wheel').onclick = () => dialog.close()
dialog.addEventListener('close', wheelSettings.clear)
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

function button(code: string, pressed = true) {
    if (!generation || pending || mode.kind !== 'drive' || paused) return
    send({ type: 'button', data: { code, pressed } })
}

function sendCurrentInput() {
    const data = sampleInput()
    if (data) send({ type: 'input', data })
}

function steeringSource() {
    return wheelEnabled ? 'wheel' : !touchEnabled ? 'keyboard' : tilt.active ? 'tilt' : 'touch'
}

function sampleInput(): Input | undefined {
    const polled = dialog.open || wheelEnabled
    if (polled) {
        wheelSettings.poll(!paused && mode.kind === 'drive')
        liveForce.poll()
        useWheel.disabled = !wheel.connected
        if (wheelEnabled && !wheel.connected) {
            torque.stop('Руль отключён')
            wheelEnabled = false
            pauseForInterruption()
            updateInput()
            if (garage.dialog.open) garage.dialog.close()
            if (!dialog.open) dialog.showModal()
            return
        }
    }

    if (wheelEnabled) {
        const shift = wheel.takeShift()
        if (shift) button(shift)
    }
    const axes = touchEnabled ? touch.sample() : wheelEnabled ? wheel.sample() : undefined
    if (axes && tilt.active) axes.steering = tilt.travel
    return {
        axes, rawAxis: wheelEnabled ? wheel.steering : null,
        steeringSource: steeringSource(),
        steeringAssist: !wheelEnabled && steeringAssist.checked,
        steeringGyro: !wheelEnabled && steeringGyro.checked,
        tilt: tilt.active ? tilt.response : undefined,
        autoClutch: autoClutch.checked, autoShift: autoShift.checked,
        restriction: ffbRestriction(), polled, diagnostics, liveForce: liveForce.driving
    }
}

const autoClutch = document.querySelector<HTMLInputElement>('#clutch')!
const autoShift = document.querySelector<HTMLInputElement>('#shift')!
const steeringAssist = document.querySelector<HTMLInputElement>('#steering-assist')!
const steeringGyro = document.querySelector<HTMLInputElement>('#steering-gyro')!
const assistSettingsKey = 'car-simulator.assists.v1'

function restoreAssistSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(assistSettingsKey) ?? '{}')
        if (typeof saved?.autoClutch === 'boolean') autoClutch.checked = saved.autoClutch
        if (typeof saved?.autoShift === 'boolean') autoShift.checked = saved.autoShift
        if (typeof saved?.steeringAssist === 'boolean') steeringAssist.checked = saved.steeringAssist
        if (typeof saved?.steeringGyro === 'boolean') steeringGyro.checked = saved.steeringGyro
    } catch {}
}

function saveAssistSettings() {
    try {
        localStorage.setItem(assistSettingsKey, JSON.stringify({
            autoClutch: autoClutch.checked,
            autoShift: autoShift.checked,
            steeringAssist: steeringAssist.checked,
            steeringGyro: steeringGyro.checked,
        }))
    } catch {}
}

restoreAssistSettings()
autoClutch.addEventListener('change', saveAssistSettings)
autoShift.addEventListener('change', saveAssistSettings)
steeringAssist.addEventListener('change', saveAssistSettings)
steeringGyro.addEventListener('change', saveAssistSettings)

const views = ['chase', 'driver', 'orbit', 'plan', 'side']
let diagnostics = false
document.querySelector('main')!.classList.add('clean')
stand.setDiagnostics(false)
const full = element('fullscreen')
const homeFull = element('home-full')
function updateScreen() {
    homeFull.title = full.title = document.fullscreenElement ? 'В окно' : 'На весь экран'
}
updateScreen()
homeFull.hidden = full.hidden = !document.fullscreenEnabled
document.addEventListener('fullscreenchange', updateScreen)
homeFull.onclick = full.onclick = async () => {
    try {
        if (document.fullscreenElement) await document.exitFullscreen()
        else await document.documentElement.requestFullscreen()
    } catch {
        updateScreen()
        full.title = 'Браузер отклонил переключение экрана'
    }
}
let menuRequested = false
const engineeringRuns = element('engineering-runs')
const pauseMenu = element('pause-menu')
const cameras = document.querySelector<HTMLDetailsElement>('#cameras')!
const playback = element('playback')
const playToggle = element('play-toggle')
const playLine = playback.querySelector('i')!

function playbackTime(steps: number) {
    const tenths = Math.floor(steps * 10 / stepsPerSecond)
    const seconds = Math.floor(tenths / 10) % 60
    return Math.floor(tenths / 600) + ':' + String(seconds).padStart(2, '0') + '.' + tenths % 10
}

function restoreInterface() {
    if (scene.classList.contains('film')) toggleInterface()
}

function toggleInterface() {
    cameras.open = false
    scene.classList.toggle('film')
    displayPauseMenu()
}

function displayPlayback(steps: number, duration: number) {
    const position = playbackTime(steps)
    const label = finished ? 'Ещё раз' : paused ? 'Продолжить · P' : 'Пауза · P'
    if (playToggle.title !== label) {
        playToggle.title = label
        playback.classList.toggle('stopped', paused)
        playback.querySelector('b')!.textContent = finished ? 'Конец повтора' : paused ? 'Пауза' : 'Повтор'
    }
    if (element('play-position').textContent !== position) element('play-position').textContent = position
    playLine.style.transform = `scaleX(${steps / duration})`
}

function toggleDiagnostics() {
    restoreInterface()
    menuRequested = false
    diagnostics = !diagnostics
    element('pause-hide').hidden = diagnostics
    engineeringRuns.hidden = !diagnostics
    document.querySelector('main')!.classList.toggle('clean', !diagnostics)
    element('diagnostics').classList.toggle('active', diagnostics)
    stand.setDiagnostics(diagnostics)
    if (diagnostics) liveForce.redraw()
    element('diagnostics').textContent = diagnostics ? 'Скрыть данные · F3' : 'Инженерный режим · F3'
    element('home-engineering').classList.toggle('active', diagnostics)
    if (settings.open) describeSettings()
    displayClock()
}
element('home-engineering').onclick = toggleDiagnostics
element('diagnostics').onclick = toggleDiagnostics
element('leave-diagnostics').onclick = toggleDiagnostics
function openPauseMenu() {
    menuRequested = true
    pause()
}
element('engineering-menu').onclick = openPauseMenu
document.addEventListener('pointerdown', event => {
    if (!cameras.contains(event.target as Node)) cameras.open = false
})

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
        recordGameEvent('model_load_error', { part })
        console.error('Не удалось загрузить GR86', part, error)
        if (part === 'interior' && !waitingForInterior) return
        modelLoading.fail(part, modelFailureReason(error), part === 'exterior', () => loadModel(part, true))
        return
    } finally {
        loadingModel = false
    }

    modelLoading.panel.hidden = true
    if (part === 'exterior') allowStart()
    else if (waitingForInterior) requestView('driver')
}

for (const id of views) element(id).onclick = () => {
    cameras.open = false
    requestView(id)
}
requestView('chase')
let pressX = 0
let pressY = 0
canvas.onpointerdown = event => {
    pressX = event.clientX
    pressY = event.clientY
    for (const id of ['side','orbit']) element(id).classList.remove('active')
}
canvas.onclick = event => {
    if (Math.hypot(event.clientX - pressX, event.clientY - pressY) < 8) restoreInterface()
}

const mm = (value: number) => Math.round(value * 1000)
const dimensions = `· База ${mm(coupe.wheelbase)} мм · Колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`

const starter = document.querySelector<HTMLButtonElement>('#starter')!
function requestEngineStart() {
    if (!paused && frame?.instruments.drive.canStartEngine) button('KeyI')
}
starter.onclick = requestEngineStart

const laps = new LapPanel()

element('key-hint').append(document.querySelector('.keys')!.cloneNode(true))

function displayTrip(data: Display) {
    const seconds = Math.floor(data.current.step * dt)
    const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    const distance = data.distance < 1000 ? Math.round(data.distance) + ' м' : (data.distance / 1000).toFixed(2) + ' км'
    element('trip').textContent = duration + '   ·   ' + distance
}

function displayPauseMenu() {
    const automatic = !diagnostics && mode.kind !== 'replay'
    const visible = paused && !scene.classList.contains('film') && !starting && !pending && (automatic || menuRequested) && !failed && !mainMenu.open
    const hidden = !visible
    if (pauseMenu.hidden !== hidden) {
        pauseMenu.hidden = hidden
        document.querySelector('main')!.inert = visible
        pauseMenu.scrollTop = 0
        cameras.open = false
        if (visible && frame) {
            displayTrip(frame)
            element('resume').focus({ preventScroll: true })
        }
    }
    if (hidden) return

    const title = finished ? (mode.kind === 'replay' ? 'Повтор завершён' : 'Заезд завершён') : 'Пауза'
    if (element('pause-title').textContent !== title) {
        element('pause-title').textContent = title
        element('resume').textContent = finished ? 'Ещё раз' : 'Продолжить'
    }
}

function displayClock() {
    if (!frame) return
    const replay = mode.kind !== 'drive'
    const { drive } = frame.instruments
    const steps = frame.current.step
    if (mode.kind === 'replay') displayPlayback(steps, frame.recordedSteps)
    starter.hidden = paused || replay || !drive.stalled
    starter.disabled = !drive.canStartEngine
    displayPauseMenu()
    element('pause').textContent = finished ? 'Ещё раз' : paused ? 'Продолжить' : 'Пауза'
    element('status').textContent = (replay ? 'ПОВТОР' : 'ЗАПИСЬ') + (paused ? ' · ПАУЗА' : ` · ${stepsPerSecond} ГЦ`)
    replayButton.disabled = !frame.recordedSteps
    element('reset').textContent = replay ? 'За руль' : 'Начать заново'
    const showKeys = hudPreferences.keys ?? (!touchEnabled && !wheelEnabled)
    element('key-hint').hidden = paused || replay || !showKeys
    element('timer').textContent = (steps / stepsPerSecond).toFixed(3) + ' с'
    element('counter').textContent = 'Шаги ' + steps
    document.querySelector('output')!.textContent = [
        Math.round(fps) + ' FPS',
        'Шаг стенда ' + frame.stepMs.toFixed(3) + ' мс',
        'Отставание ' + frame.lagMs.toFixed(1) + ' мс'
    ].join('\n')
}

function pause() {
    restoreInterface()
    starting = false
    liveForce.stop('Пауза')
    if (pending) pending.resume = false
    torque.stop('Пауза')
    clearInput()
    paused = true
    if (generation) stateRequest = send({ type: 'pause' })
    sound.pause(true)
    displayClock()
}

function pauseForInterruption() {
    resumeOnClose = false
    pause()
}

function resume() {
    liveForce.stop('Возобновление заезда')
    if (pending || mainMenu.open || !generation || document.querySelector('dialog[open]')) return
    if (!paused || finished || failed || document.hidden || !document.hasFocus()) return
    const data = sampleInput()
    if (!data) return
    restoreInterface()
    menuRequested = false
    paused = false
    displayPauseMenu()
    frames = 0
    fpsStart = performance.now()
    stateRequest = send({ type: 'resume', data })
    sound.pause(false)
}

function togglePause() {
    if (pending || mainMenu.open || starting) return
    if (finished) restart(mode, area, true)
    else if (paused) resume()
    else pause()
}

function freeDrive(value: Mode) {
    return value.kind === 'drive' || value.kind === 'replay'
}

function restart(next: Mode,
    location: Area,
    continueDriving: boolean,
    vehicle = activeSetup) {

    if (failed || pending) return
    starting = false
    if (generation) pause()
    pending = {
        generation: ++nextGeneration, area: location, mode: next,
        resume: continueDriving, committed: false, fromMenu: mainMenu.open
    }
    cancelPreparation.hidden = false
    preparation.showModal()
    const track = freeDrive(next) ? location.track : undefined
    send({
        type: 'prepare', selection: { mode: next, setup: vehicle, track: track?.start },
        geometry: track && (cachedTrack?.id !== track.start.id || cachedTrack.physicsVersion !== track.start.physicsVersion)
            ? track.geometry : undefined
    }, pending.generation)
}

function acceptDisplay(data: Display) {
    const previous = timeAttack.personalBest
    if (mode.kind === 'drive') timeAttack.accept(data.completedLap)
    laps.accept(data, timeAttack, previous)
    if (paused) displayTrip(data)
    frame = data
    if (data.instruments.wheels) contactFrame = data
    current = restorePose(data.current.pose)
    snapshots.reset(restorePose(data.previous.pose))
    snapshots.push(current)
    stand.updateSmoke(data.current.step * dt, current, data.signals.at(-1))
    for (const step of data.chase) stand.stepChase(step, dt)
    const parking = mode.kind === 'trial' || (freeDrive(mode) && !area.track)
    sound.append(data.first, data.signals, data.instruments, current.orientation, parking, freeDrive(mode) ? area.track?.view.walls : undefined)
}

function ready(message: Extract<FromSimulation, { type: 'ready' }>) {
    if (pending?.generation !== message.generation) return
    generation = pending.generation
    mode = pending.mode
    menuRequested = false
    const replay = mode.kind === 'replay'
    scene.classList.toggle('replaying', replay)
    playback.hidden = !replay
    element('open-pause').title = replay ? 'Меню · Esc' : 'Пауза · P'
    replayButton.textContent = replay ? 'С начала' : 'Посмотреть повтор'
    if (replay) element('play-duration').textContent = playbackTime(message.data.recordedSteps)
    const oldView = area.track?.view
    area = pending.area
    const { resume: continueDriving, fromMenu } = pending
    const first = !frame
    preparation.close()
    pending = undefined
    paused = true
    finished = false
    report = undefined
    cancelInteriorView()
    updateInput()
    const free = freeDrive(mode)
    const track = free ? area.track : undefined
    if (mode.kind === 'drive') void recordFirstTrackLoad(track?.entry.slug ?? 'parking')
    if (track) cachedTrack = track.start
    const parking = !track && (free || mode.kind === 'trial')
    activeSetup = message.setup
    garage.display(activeSetup)
    timeAttack.start(track)
    stand.setArea(track?.view ?? (parking ? 'parking' : 'grid'), message.surface)
    if (oldView && oldView !== area.track?.view) oldView.dispose()
    if (mode.kind === 'drive') savePosition(area.position)
    const title = free ? locationName(area.position) : message.title
    const names = { trial: 'Испытание', maneuver: 'Манёвр', replay: 'Повтор' }
    rideName = mode.kind === 'drive' ? title : names[mode.kind] + ' · ' + title
    laps.start(rideName, !!track, mode.kind === 'replay')
    element('site').textContent = track?.entry.title.toUpperCase() ?? (parking ? 'ПАРКОВКА · 120 × 120 М' : 'СЕТКА · 1 М')
    element('size').textContent = mode.kind === 'trial' ? message.title
        : (track ? track.entry.title + ' ' : parking ? 'Парковка ' : 'Сетка 1 м ') + dimensions
    element('pause-location').textContent = 'GR86   /   ' + (mode.kind === 'drive' ? element('site').textContent : rideName)
    const back = element('drive-again')
    back.hidden = mode.kind === 'drive' || replay
    if (mode.kind !== 'drive') back.textContent = names[mode.kind] + ' · За руль'
    sound.reset()
    sound.pause(true)
    torque.reset()
    contactFrame = undefined
    stand.resetSmoke()
    acceptDisplay(message.data)
    stand.resetCamera(new Vector3().fromArray(message.data.instruments.center))
    if (first) {
        mixer.start()
        canvas.after(modelLoading.panel)
        recordGameEvent('game_start', {
            track: track?.entry.slug ?? 'parking', quality: track?.view.quality ?? 'default',
            input: steeringSource(), model
        })
    }
    if (fromMenu) leaveMenu()
    starting = continueDriving
    displayClock()
}

function showError(reason: string, title = 'СИМУЛЯЦИЯ ПРИОСТАНОВЛЕНА') {
    replayError.querySelector('small')!.textContent = title
    replayError.querySelector('p')!.textContent = reason
    if (!replayError.open) replayError.showModal()
}

function failWorker() {
    if (failed) return
    failed = true
    pauseForInterruption()
    worker?.terminate()
    preparation.close()
    mainMenu.close()
    replayError.querySelector('button')!.textContent = 'Перезагрузить'
    replayError.oncancel = event => event.preventDefault()
    replayError.onclose = () => location.reload()
    showError('Не удалось продолжить симуляцию. Перезагрузите страницу для повторного запуска.', 'ОШИБКА СИМУЛЯЦИИ')
}

function receive({ data: message }: MessageEvent<FromSimulation>) {
    if (message.seq <= receivedSeq) return
    receivedSeq = message.seq
    if (message.type === 'maneuvers') {
        message.names.forEach((name, i) => runs.add(new Option(name, String(i))))
        runs.value = ''
        runs.disabled = start.hidden
        return
    }
    if (message.generation === pending?.generation) {
        if (message.type === 'prepared') {
            cancelPreparation.hidden = true
            pending.committed = true
            send({ type: 'commit' }, pending.generation)
        } else if (message.type === 'ready') ready(message)
        else if (message.type === 'error') {
            if (pending.mode.kind === 'drive' && pending.area.track) {
                recordGameEvent('track_load_error', { track: pending.area.track.entry.slug, stage: 'simulation' })
            }
            const replay = pending.mode.kind === 'replay'
            discardPreparation()
            showError(message.reason, replay ? 'ПОВТОР НЕДОСТУПЕН' : 'НЕ УДАЛОСЬ ПОДГОТОВИТЬ ЗАЕЗД')
        }
        return
    }
    if (message.generation !== generation || pending?.committed) return
    switch (message.type) {
        case 'snapshots': {
            const receivedMs = nowMs()
            if (mode.kind === 'drive' && area.track && message.data.results) {
                for (const result of message.data.results) {
                    if (!result.invalid) recordGameEvent('lap_completed', { track: area.track.entry.slug })
                }
            }
            acceptDisplay(message.data)
            send({ type: 'received' })
            if (!message.paused) liveForce.accept(message.data, message.timeMs, receivedMs)
            break
        }
        case 'state':
            if (message.request < stateRequest) break
            if (message.paused) liveForce.stop('Симуляция остановлена')
            paused = message.paused
            sound.pause(paused)
            if (message.reason) {
                clearInput()
                resumeOnClose = false
                showError(message.reason)
            }
            break
        case 'finished':
            restoreInterface()
            liveForce.stop('Заезд завершён')
            finished = paused = true
            report = message.result
            sound.pause(true)
            break
        case 'reset':
            if (!pending && !mainMenu.open) reset(0, 0, true)
            break
        case 'torque':
            torque.receive(message.data)
            if (message.data.type === 'frame' && ffbLab.dialog.open) ffbLab.refreshSignal()
            break
    }
}

const preparation = document.querySelector<HTMLDialogElement>('#preparation')!
const cancelPreparation = document.querySelector<HTMLButtonElement>('#cancel-preparation')!
function discardPreparation() {
    if (!pending || pending.committed) return
    send({ type: 'cancel' }, pending.generation)
    const view = pending.area.track?.view
    if (view && view !== area.track?.view) view.dispose()
    pending = undefined
    preparation.close()
    displayPauseMenu()
}
cancelPreparation.onclick = discardPreparation
preparation.oncancel = event => {
    event.preventDefault()
    discardPreparation()
}

const settings = document.querySelector<HTMLDialogElement>('#settings')!
function setupHudPreferences() {
    const key = 'hud.v2'
    const panel = element('hud-settings')
    const rows = panel.querySelectorAll<HTMLElement>('[data-hud]')
    const overrides: Record<string, boolean | undefined> = {}
    try {
        const saved = JSON.parse(localStorage.getItem(key) ?? '{}')
        for (const row of rows) {
            const name = row.dataset.hud!
            const value = saved?.[name]
            if (typeof value === 'boolean') overrides[name] = value
        }
    } catch {}

    function apply() {
        for (const row of rows) {
            const name = row.dataset.hud!
            const value = overrides[name]
            if (name !== 'keys') scene.classList.toggle('hide-' + name, value === false)
            const state = value === undefined ? 'auto' : value ? 'on' : 'off'
            row.querySelector<HTMLInputElement>('input[value=' + state + ']')!.checked = true
        }
        const count = Object.keys(overrides).length
        element('hud-menu').querySelector('small')!.textContent = count ? 'Вручную ' + count + ' из ' + rows.length : 'Авто'
    }

    function save() {
        apply()
        try { localStorage.setItem(key, JSON.stringify(overrides)) } catch {}
    }

    for (const row of rows) {
        const group = document.createElement('div')
        const name = row.dataset.hud!
        for (const [value, title] of [['auto', 'Авто'], ['on', 'Вкл'], ['off', 'Выкл']]) {
            const label = document.createElement('label')
            const input = document.createElement('input')
            input.type = 'radio'
            input.name = name
            input.value = value
            input.onchange = () => {
                if (value === 'auto') delete overrides[name]
                else overrides[name] = value === 'on'
                save()
            }
            label.append(input, title)
            group.append(label)
        }
        row.append(group)
    }
    element('hud-reset').onclick = () => {
        for (const name of Object.keys(overrides)) delete overrides[name]
        save()
    }
    apply()
    return overrides
}
const hudPreferences = setupHudPreferences()

const quality = settings.querySelector<HTMLSelectElement>('#graphics select')!
quality.value = choice.quality
quality.onchange = async () => {
    const level = quality.value === 'compact' ? 'compact' : 'high'
    if (!await changeQuality(level, stand.renderer, area.track)) {
        quality.value = choice.quality
        describeSettings()
        return
    }
    choice.quality = area.quality = level
    describeSettings()
    saveQuality(level)
    stand.resize()
}

function describeSettings() {
    const controls = { wheel: 'Руль', tilt: 'Наклоном', touch: 'Пальцем', keyboard: 'Клавиатура' }
    element('controls-menu').querySelector('small')!.textContent = controls[steeringSource()]
    const assists = [autoClutch, autoShift, steeringAssist, steeringGyro]
    const available = wheelEnabled ? assists.slice(0, 2) : assists
    openAssists.querySelector('small')!.textContent = 'Включено ' + available.filter(item => item.checked).length + ' из ' + available.length
    element('graphics-menu').querySelector('small')!.textContent = quality.selectedOptions[0].text
    element('engineering-tab').querySelector('small')!.textContent = diagnostics ? 'Включён' : 'Выключен'
    element('home-engineering').textContent = diagnostics ? 'Выключить · F3' : 'Включить · F3'
}

const compactSettings = matchMedia('(max-width: 700px), (max-height: 460px)')
const categories = settings.querySelectorAll<HTMLButtonElement>('nav button')
function showCategory(category?: HTMLButtonElement) {
    for (const button of categories) {
        button.classList.toggle('active', button === category)
        element(button.dataset.page!).hidden = button !== category
    }
    settings.classList.toggle('browsing', !category)
    mixer.monitor(category?.id === 'audio')
    settings.scrollTop = 0
}

for (const category of categories) {
    category.onclick = () => {
        showCategory(category)
        if (compactSettings.matches) element('settings-back').focus()
    }
}
function backFromSettings() {
    const active = settings.querySelector<HTMLButtonElement>('nav .active')
    if (compactSettings.matches && active) {
        showCategory()
        active.focus()
    } else settings.close()
}
compactSettings.onchange = () => {
    if (settings.open && !compactSettings.matches && settings.classList.contains('browsing')) showCategory(categories[0])
}
settings.oncancel = event => {
    event.preventDefault()
    backFromSettings()
}
settings.onclose = () => mixer.monitor(false)
element('assist-panel').onchange = describeSettings
element('settings-back').onclick = backFromSettings
element('pause-settings').onclick = element('home-settings').onclick = () => {
    element('engineering-tab').hidden = !mainMenu.open
    describeSettings()
    showCategory(compactSettings.matches ? undefined : categories[0])
    settings.showModal()
}

let rideName = ''
const continuation = element('continue')
function showHome() {
    if (pending || failed) return
    resumeOnClose = false
    pause()
    cancelInteriorView()
    mainMenu.showModal()
    element('engineering-settings').append(engineeringRuns)
    element('home-card').scrollTop = 0
    displayPauseMenu()
    continuation.hidden = !generation
    element('continue-action').textContent = finished ? 'Ещё раз' : 'Продолжить'
    element('continue-ride').textContent = rideName
    start.textContent = generation ? 'Новый заезд' : 'Ехать'
    displayTrackButton(choice.position)
    stand.resize()
}

function leaveMenu() {
    settings.close()
    document.querySelector('header .views')!.append(engineeringRuns)
    mainMenu.close()
    stand.resize()
}

element('home').onclick = showHome
continuation.onclick = () => {
    if (pending || preparing) return
    leaveMenu()
    if (finished) togglePause()
    else starting = true
    displayPauseMenu()
}
element('tracks').onclick = async () => {
    const selected = await requestTrackChoice(choice.position)
    if (!selected) return
    choice.position = selected
    displayTrackButton(selected)
}

const replace = document.querySelector<HTMLDialogElement>('#replace')!
function confirmReplacement(title: string, replaceRecording: boolean) {
    replace.querySelector('p')!.textContent = title + '. Текущий заезд «' + rideName +
        '» будет завершён. Продолжить его после запуска не получится.' +
        (replaceRecording && frame?.recordedSteps ? ' Запись повтора будет заменена.' : '')
    replace.returnValue = ''
    return new Promise<boolean>(resolve => {
        replace.onclose = () => resolve(replace.returnValue === 'yes')
        replace.showModal()
    })
}

async function launch(next: Mode, title: string) {
    if (pending || preparing || failed || starting) return
    if (next.kind === 'drive' ? !mainMenu.open : !diagnostics) return
    if (!paused) pause()
    preparing = true
    interrupted = false
    sound.enable()
    try {
        if (generation && !await confirmReplacement(title, next.kind === 'drive')) return
        const location = next.kind === 'drive' ? await prepareArea(choice, stand.renderer, area.track) : area
        if (!location) return
        if (failed) {
            if (location.track && location.track !== area.track) location.track.view.dispose()
            return
        }
        restart(next, location, !interrupted, mainMenu.open ? nextSetup : activeSetup)
    } finally {
        preparing = false
    }
}

async function reset(roll = 0, lift = 0, continueDriving = !paused || mode.kind !== 'drive') {
    if (mode.kind === 'replay') {
        if (pending || preparing || starting || failed) return
        const playing = !paused
        pause()
        interrupted = false
        if (!await confirmReplacement('Начать новый заезд', true)) {
            if (playing && !interrupted) resume()
            return
        }
        if (interrupted) continueDriving = false
    }
    const nextArea = roll || lift || mode.kind === 'trial' ? { ...parkingArea, quality: area.quality } : area
    restart({ kind: 'drive', roll, lift }, nextArea, continueDriving)
}

const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
replayButton.onclick = () => restart({ kind: 'replay' }, area, true)
const runs = document.querySelector<HTMLSelectElement>('#runs')!
runs.onchange = () => {
    if (!runs.value) return
    void launch({ kind: 'maneuver', index: Number(runs.value) }, runs.selectedOptions[0].text)
    runs.value = ''
    runs.blur()
}

let resumeOnClose = false
element('open-ffb-lab').onclick = () => {
    resumeOnClose = !paused
    pause()
    ffbLab.open()
    send({ type: 'torque', data: { type: 'frame' } })
}
ffbLab.dialog.onclose = () => {
    if (resumeOnClose) resume()
}
element('test-lanes').onclick = () => {
    resumeOnClose = !paused
    pause()
    trials.open()
}
trials.dialog.onclose = () => {
    if (trials.dialog.returnValue === 'start') {
        const next = { kind: 'trial' as const, ...trials.read() }
        if (finished && mode.kind === 'trial' && !mainMenu.open) restart(next, area, true)
        else void launch(next, 'Испытание · ' + next.speed + ' км/ч')
    } else if (trials.dialog.returnValue === 'drive') reset()
    else if (resumeOnClose) resume()
}
element('next-setup').onclick = () => {
    garage.open(nextSetup, true, frame ? 'Только для нового заезда. Текущий останется без изменений.'
        : 'Настройки применятся при старте заезда.')
}
element('setup').onclick = () => {
    const notice = !freeDrive(mode) ? 'Сценарий начнётся заново с новыми настройками.'
        : frame?.recordedSteps ? 'Заезд начнётся заново. Текущая запись повтора будет заменена.'
        : 'Заезд начнётся заново с новыми настройками.'
    garage.open(activeSetup, false, notice)
}
garage.dialog.onclose = () => {
    stand.showroom.endInspection()
    if (garage.dialog.returnValue !== 'apply') return
    if (mainMenu.open) nextSetup = garage.read()
    else restart(freeDrive(mode) ? { kind: 'drive' } : mode, area, true, garage.read())
}
element('pause').onclick = togglePause
element('open-pause').onclick = () => mode.kind === 'replay' ? openPauseMenu() : togglePause()
playToggle.onclick = togglePause
element('play-restart').onclick = () => restart(mode, area, true)
element('pause-hide').onclick = element('play-hide').onclick = toggleInterface
element('resume').onclick = togglePause
element('drive-again').onclick = element('play-drive').onclick = () => reset()
element('step').onclick = () => {
    liveForce.stop('Пошаговый режим')
    torque.stop('Пошаговый режим')
    if (!finished && !pending && !starting) {
        const data = sampleInput()
        if (!data) return
        sound.pause(true)
        paused = true
        clearInput()
        stateRequest = send({ type: 'singleStep', data })
    }
}
element('reset').onclick = () => reset(0, 0, true)
element('tilt').onclick = () => reset(Math.PI / 60)
element('drop').onclick = () => reset(0, .15)
mainMenu.oncancel = event => event.preventDefault()

const installGame = element('install-game')
const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const standalone = matchMedia('(display-mode: standalone)').matches ||
    ('standalone' in navigator && navigator.standalone === true)
if (appleMobile && !standalone) {
    installGame.hidden = false
    installGame.onclick = () => document.querySelector<HTMLDialogElement>('#install-guide')!.showModal()
}

const trialButton = document.querySelector<HTMLButtonElement>('#test-lanes')!
function allowStart() {
    start.hidden = trialButton.disabled = false
    runs.disabled = runs.options.length === 1
    if (!document.querySelector('dialog[open]:not(#start-screen)')) start.focus({ preventScroll: true })
}
start.onclick = () => launch({ kind: 'drive' }, locationName(choice.position))
modelLoading.fallback.onclick = () => {
    stand.showFallback()
    model = 'fallback'
    modelLoading.panel.hidden = true
    allowStart()
    start.click()
}

window.addEventListener('keydown', event => {
    if (event.code === 'F3' && mainMenu.open && !document.querySelector('dialog[open]:not(#start-screen,#settings)')) {
        event.preventDefault()
        if (!event.repeat) toggleDiagnostics()
        return
    }
    if (document.querySelector('dialog[open]') || event.ctrlKey || event.altKey || event.metaKey || event.target === runs) return
    const code = event.code
    if (!pauseMenu.hidden && code === 'Space' && event.target instanceof HTMLButtonElement) return
    if (code === 'Space' || code.startsWith('Arrow') || code === 'Backspace') event.preventDefault()
    if (event.repeat) return
    const playbackControls = mode.kind === 'replay' && pauseMenu.hidden && !pending && !starting
    if (code === 'KeyH' && !diagnostics && (playbackControls || !pauseMenu.hidden || scene.classList.contains('film'))) {
        return toggleInterface()
    }
    if (code === 'Escape' && scene.classList.contains('film') && element('force-stop').hidden) return restoreInterface()
    if (!pauseMenu.hidden && code === 'Escape' && element('force-stop').hidden) {
        if (mode.kind === 'replay') {
            menuRequested = false
            displayPauseMenu()
        } else if (!finished) resume()
        return
    }
    if (playbackControls) {
        if (code === 'Escape' && element('force-stop').hidden) return openPauseMenu()
        if (code === 'Space') return togglePause()
    }
    if (code === 'F3') {
        event.preventDefault()
        toggleDiagnostics()
    } else if (code === 'KeyP') togglePause()
    else if (code === 'KeyI') requestEngineStart()
    else if (code === 'KeyC') {
        cancelInteriorView()
        stand.toggleFixedCamera()
    } else if (code === 'Backspace') reset()
    else if (!touchEnabled) button(code)
})
window.addEventListener('keyup', event => button(event.code, false))
function interruptDriving() {
    interrupted = true
    pauseForInterruption()
    tilt.interrupt()
}

window.addEventListener('blur', interruptDriving)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) interruptDriving()
})

function draw(alpha: number) {
    snapshots.interpolate(displayPose, alpha)
    const ghost = frame && timeAttack.update(displayPose, frame.timing, frame.instruments.linear, (1 - alpha) * dt)
    const { camera, inside, fixed } = stand.draw(displayPose, alpha, ghost)
    showCockpit(inside)
    sound.view(camera, inside, fixed)
}

function render(time: number) {
    requestAnimationFrame(render)
    if (failed) return
    if (mainMenu.open) {
        if (dialog.open || wheelEnabled) sampleInput()
        stand.showroom.draw()
        return
    }
    if (!frame) return
    frames++
    if (time - fpsStart >= 500) {
        if (!paused && mode.kind === 'drive') recordDrivingInterval((time - fpsStart) / 1000, frames)
        fps = frames * 1000 / (time - fpsStart)
        fpsStart = time
        frames = 0
    }
    sendCurrentInput()
    if (!touch.panel.hidden) {
        const { speed, drive } = frame.instruments
        touch.updateButtons(autoShift.checked, autoClutch.checked, Math.abs(speed) <= .5, drive.stalled || drive.cranking)
        touch.showSteering(frame.current.pose.steering, tilt.active ? tilt.target : undefined)
    }
    if (report && !document.querySelector('dialog[open]')) {
        resumeOnClose = false
        trials.open(report)
        report = undefined
    }
    displayClock()
    const { instruments } = frame
    garage.indicate(instruments.absActive, instruments.tcActive)
    torque.frame(time, diagnostics)
    updateInstruments(instruments, !starter.hidden)
    if (diagnostics && contactFrame) {
        const { instruments, acceleration, current } = contactFrame
        updateDiagnostics(instruments, acceleration, restorePose(current.pose).orientation)
        contactFrame = undefined
    }
    const alpha = paused ? 1 : Math.max(0, Math.min(1, (nowMs() - frame.current.dueMs) * stepsPerSecond / 1000))
    draw(alpha)
    if (starting) {
        starting = false
        resume()
    }
}

try {
    worker = new SimulationWorker()
    worker.onerror = failWorker
    worker.onmessageerror = failWorker
    worker.onmessage = receive
    updateInput()
    showHome()
    void loadModel('exterior')
    requestAnimationFrame(render)
} catch {
    failWorker()
}
