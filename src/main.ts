import { createCameraControls } from './app/cameraControls'
import { setupScreen } from './ui/screen'
import { createPlayback } from './ui/playback'
import { createRenderLoop } from './app/renderLoop'
import { createInputController } from './app/inputController'
import { setupHudPreferences } from './ui/hudPreferences'
import { setupSettingsNavigation } from './ui/settingsNavigation'
import { SimulationClient } from './app/simulationClient'
import { Session, freeDrive, type Area } from './app/session'
import { TimeAttack } from './scenarios/timeAttack'
import { createMixer } from './ui/mixer'
import { recordFirstTrackLoad, recordGameEvent } from './app/analytics'
import { Sound } from './audio/sound'
import { createTrials, type TrialReport } from './scenarios/trials'
import { createGarage } from './ui/garage'
import { defaultSetup } from './vehicle/setup'
import { createTorqueMonitor } from './ui/diagnostics/torqueMonitor'
import { setupFfbLab } from './ui/diagnostics/ffbLab'
import { setupLiveForcePanel } from './ui/diagnostics/liveForcePanel'
import { isPulse } from './ffb/liveForce'
import { Vector3 } from 'three'
import { dt, nowMs, stepsPerSecond } from './simulation/clock'
import { coupe } from './vehicle/coupe'
import type { Display, FromSimulation, Mode } from './simulation/simulationProtocol'
import { restorePose } from './simulation/telemetry'
import { updateDiagnostics, updateInstruments } from './ui/instruments'
import { createStand } from './rendering/scene'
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
const client = new SimulationClient()
const session = new Session(client, parkingArea)
const renderLoop = createRenderLoop(session, stand, timeAttack, sound)
let report: TrialReport | undefined
let frame: Display | undefined
let contactFrame: Display | undefined

function ffbRestriction(): string | undefined {
    if (document.hidden || !document.hasFocus()) return 'Страница неактивна'
    if (document.querySelector('dialog[open]')) return 'Закройте диалог'
    if (session.mode.kind !== 'drive') return 'Повтор или испытание'
    if (session.paused || session.pending) return 'Заезд приостановлен'
    if (!input.wheelEnabled || !input.steeringConfirmed) return 'Назначьте и подтвердите ось руля'
}

const torque = createTorqueMonitor(ffbRestriction, data => session.send({ type: 'torque', data }))
const ffbLab = setupFfbLab(torque.readSignal)
element('audio').addEventListener('click', () => {
    liveForce.stop('Настройки звука')
    torque.stop('Настройки звука')
})
document.querySelector('aside')!.append(torque.panel)
const liveForce = setupLiveForcePanel(forceMode => {
    if (document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return 'Окно игры неактивно'
    if (session.pending || session.failed || session.mode.kind !== 'drive') return 'Нужен свободный заезд'
    if (isPulse(forceMode)) return session.paused ? undefined : 'Для импульса поставьте игру на паузу'
    if (session.paused) return 'Продолжите заезд'
    if (!input.wheelEnabled || !input.simucubeSteering) return 'Назначьте A0 Simucube 2 Pro и включите руль'
    return ffbRestriction()
})
const input = createInputController(session, liveForce, torque, {
    button, pause, pauseForInterruption, describeSettings, ffbRestriction,
    speed: () => frame?.instruments.speed ?? 0,
    diagnostics: () => diagnostics,
    closeGarage() { if (garage.dialog.open) garage.dialog.close() }
})
const { clearInput, updateInput, sampleInput, steeringSource } = input

function button(code: string, pressed = true) {
    if (!session.generation || session.pending || session.mode.kind !== 'drive' || session.paused) return
    session.send({ type: 'button', data: { code, pressed } })
}

function sendCurrentInput() {
    const data = sampleInput()
    if (data) session.send({ type: 'input', data })
}

let diagnostics = false
document.querySelector('main')!.classList.add('clean')
stand.setDiagnostics(false)
setupScreen()

let menuRequested = false
const engineeringRuns = element('engineering-runs')
const pauseMenu = element('pause-menu')
const cameras = document.querySelector<HTMLDetailsElement>('#cameras')!
const cameraControls = createCameraControls(stand, canvas, cameras, restoreInterface, allowStart, () => start.click())
const { cancelInteriorView } = cameraControls
const playback = createPlayback(togglePause)

function restoreInterface() {
    if (scene.classList.contains('film')) toggleInterface()
}

function toggleInterface() {
    cameras.open = false
    scene.classList.toggle('film')
    displayPauseMenu()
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
const mm = (value: number) => Math.round(value * 1000)
const dimensions = `· База ${mm(coupe.wheelbase)} мм · Колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`

const starter = document.querySelector<HTMLButtonElement>('#starter')!
function requestEngineStart() {
    if (!session.paused && frame?.instruments.drive.canStartEngine) button('KeyI')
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
    const automatic = !diagnostics && session.mode.kind !== 'replay'
    const visible = session.paused && !scene.classList.contains('film') && !session.starting && !session.pending && (automatic || menuRequested) && !session.failed && !mainMenu.open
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

    const title = session.finished ? (session.mode.kind === 'replay' ? 'Повтор завершён' : 'Заезд завершён') : 'Пауза'
    if (element('pause-title').textContent !== title) {
        element('pause-title').textContent = title
        element('resume').textContent = session.finished ? 'Ещё раз' : 'Продолжить'
    }
}

function displayClock() {
    if (!frame) return
    const replay = session.mode.kind !== 'drive'
    const { drive } = frame.instruments
    const steps = frame.current.step
    if (session.mode.kind === 'replay') playback.display(steps, frame.recordedSteps, session.paused, session.finished)
    starter.hidden = session.paused || replay || !drive.stalled
    starter.disabled = !drive.canStartEngine
    displayPauseMenu()
    element('pause').textContent = session.finished ? 'Ещё раз' : session.paused ? 'Продолжить' : 'Пауза'
    element('status').textContent = (replay ? 'ПОВТОР' : 'ЗАПИСЬ') + (session.paused ? ' · ПАУЗА' : ` · ${stepsPerSecond} ГЦ`)
    replayButton.disabled = !frame.recordedSteps
    element('reset').textContent = replay ? 'За руль' : 'Начать заново'
    const showKeys = hudPreferences.keys ?? (!input.touchEnabled && !input.wheelEnabled)
    element('key-hint').hidden = session.paused || replay || !showKeys
    element('timer').textContent = (steps / stepsPerSecond).toFixed(3) + ' с'
    element('counter').textContent = 'Шаги ' + steps
    document.querySelector('output')!.textContent = [
        Math.round(renderLoop.fps) + ' FPS',
        'Шаг стенда ' + frame.stepMs.toFixed(3) + ' мс',
        'Отставание ' + frame.lagMs.toFixed(1) + ' мс'
    ].join('\n')
}

function pause() {
    restoreInterface()
    liveForce.stop('Пауза')
    torque.stop('Пауза')
    clearInput()
    session.pause()
    sound.pause(true)
    displayClock()
}

function pauseForInterruption() {
    resumeOnClose = false
    pause()
}

function resume() {
    liveForce.stop('Возобновление заезда')
    if (!session.canResume || mainMenu.open || document.querySelector('dialog[open]')) return
    if (document.hidden || !document.hasFocus()) return
    const data = sampleInput()
    if (!data) return
    restoreInterface()
    menuRequested = false
    session.resume(data)
    displayPauseMenu()
    renderLoop.resetTiming()
    sound.pause(false)
}

function togglePause() {
    if (session.pending || mainMenu.open || session.starting) return
    if (session.finished) restart(session.mode, session.area, true)
    else if (session.paused) resume()
    else pause()
}

function restart(next: Mode,
    location: Area,
    continueDriving: boolean,
    vehicle = activeSetup) {

    if (session.failed || session.pending) return
    if (session.generation) pause()
    session.prepare(next, location, vehicle, continueDriving, mainMenu.open)
    cancelPreparation.hidden = false
    preparation.showModal()
}

function acceptDisplay(data: Display) {
    const previous = timeAttack.personalBest
    if (session.mode.kind === 'drive') timeAttack.accept(data.completedLap)
    laps.accept(data, timeAttack, previous)
    if (session.paused) displayTrip(data)
    frame = data
    if (data.instruments.wheels) contactFrame = data
    const current = renderLoop.accept(data)
    const parking = session.mode.kind === 'trial' || (freeDrive(session.mode) && !session.area.track)
    sound.append(data.first, data.signals, data.instruments, current.orientation, parking, freeDrive(session.mode) ? session.area.track?.view.walls : undefined)
}

function ready(message: Extract<FromSimulation, { type: 'ready' }>) {
    const transition = session.accept(message.generation)
    if (!transition) return
    const { oldView, resume: continueDriving, fromMenu } = transition
    menuRequested = false
    const replay = session.mode.kind === 'replay'
    scene.classList.toggle('replaying', replay)
    playback.show(replay, message.data.recordedSteps)
    element('open-pause').title = replay ? 'Меню · Esc' : 'Пауза · P'
    replayButton.textContent = replay ? 'С начала' : 'Посмотреть повтор'
    const first = !frame
    preparation.close()
    report = undefined
    cancelInteriorView()
    updateInput()
    const free = freeDrive(session.mode)
    const track = free ? session.area.track : undefined
    if (session.mode.kind === 'drive') void recordFirstTrackLoad(track?.entry.slug ?? 'parking')
    const parking = !track && (free || session.mode.kind === 'trial')
    activeSetup = message.setup
    garage.display(activeSetup)
    timeAttack.start(track)
    stand.setArea(track?.view ?? (parking ? 'parking' : 'grid'), message.surface)
    if (oldView && oldView !== session.area.track?.view) oldView.dispose()
    if (session.mode.kind === 'drive') savePosition(session.area.position)
    const title = free ? locationName(session.area.position) : message.title
    const names = { trial: 'Испытание', maneuver: 'Манёвр', replay: 'Повтор' }
    rideName = session.mode.kind === 'drive' ? title : names[session.mode.kind] + ' · ' + title
    laps.start(rideName, !!track, session.mode.kind === 'replay')
    element('site').textContent = track?.entry.title.toUpperCase() ?? (parking ? 'ПАРКОВКА · 120 × 120 М' : 'СЕТКА · 1 М')
    element('size').textContent = session.mode.kind === 'trial' ? message.title
        : (track ? track.entry.title + ' ' : parking ? 'Парковка ' : 'Сетка 1 м ') + dimensions
    element('pause-location').textContent = 'GR86   /   ' + (session.mode.kind === 'drive' ? element('site').textContent : rideName)
    const back = element('drive-again')
    back.hidden = session.mode.kind === 'drive' || replay
    if (session.mode.kind !== 'drive') back.textContent = names[session.mode.kind] + ' · За руль'
    sound.reset()
    sound.pause(true)
    torque.reset()
    contactFrame = undefined
    stand.resetSmoke()
    acceptDisplay(message.data)
    stand.resetCamera(new Vector3().fromArray(message.data.instruments.center))
    if (first) {
        mixer.start()
        canvas.after(cameraControls.panel)
        recordGameEvent('game_start', {
            track: track?.entry.slug ?? 'parking', quality: track?.view.quality ?? 'default',
            input: steeringSource(), model: cameraControls.model
        })
    }
    if (fromMenu) leaveMenu()
    session.starting = continueDriving
    displayClock()
}

function showError(reason: string, title = 'СИМУЛЯЦИЯ ПРИОСТАНОВЛЕНА') {
    replayError.querySelector('small')!.textContent = title
    replayError.querySelector('p')!.textContent = reason
    if (!replayError.open) replayError.showModal()
}

function failWorker() {
    if (session.failed) return
    session.failed = true
    pauseForInterruption()
    client.stop()
    preparation.close()
    mainMenu.close()
    replayError.querySelector('button')!.textContent = 'Перезагрузить'
    replayError.oncancel = event => event.preventDefault()
    replayError.onclose = () => location.reload()
    showError('Не удалось продолжить симуляцию. Перезагрузите страницу для повторного запуска.', 'ОШИБКА СИМУЛЯЦИИ')
}

function receive(message: FromSimulation) {
    if (message.type === 'maneuvers') {
        message.names.forEach((name, i) => runs.add(new Option(name, String(i))))
        runs.value = ''
        runs.disabled = start.hidden
        return
    }
    if (message.generation === session.pending?.generation) {
        if (message.type === 'prepared') {
            cancelPreparation.hidden = true
            session.commit()
        } else if (message.type === 'ready') ready(message)
        else if (message.type === 'error') {
            if (session.pending.mode.kind === 'drive' && session.pending.area.track) {
                recordGameEvent('track_load_error', { track: session.pending.area.track.entry.slug, stage: 'simulation' })
            }
            const replay = session.pending.mode.kind === 'replay'
            discardPreparation()
            showError(message.reason, replay ? 'ПОВТОР НЕДОСТУПЕН' : 'НЕ УДАЛОСЬ ПОДГОТОВИТЬ ЗАЕЗД')
        }
        return
    }
    if (message.generation !== session.generation || session.pending?.committed) return
    switch (message.type) {
        case 'snapshots': {
            const receivedMs = nowMs()
            if (session.mode.kind === 'drive' && session.area.track && message.data.results) {
                for (const result of message.data.results) {
                    if (!result.invalid) recordGameEvent('lap_completed', { track: session.area.track.entry.slug })
                }
            }
            acceptDisplay(message.data)
            session.send({ type: 'received' })
            if (!message.paused) liveForce.accept(message.data, message.timeMs, receivedMs)
            break
        }
        case 'state':
            if (message.paused) liveForce.stop('Симуляция остановлена')
            session.paused = message.paused
            sound.pause(session.paused)
            if (message.reason) {
                clearInput()
                resumeOnClose = false
                showError(message.reason)
            }
            break
        case 'finished':
            restoreInterface()
            liveForce.stop('Заезд завершён')
            session.finish()
            report = message.result
            sound.pause(true)
            break
        case 'reset':
            if (!session.pending && !mainMenu.open) reset(0, 0, true)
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
    if (!session.cancel()) return
    preparation.close()
    displayPauseMenu()
}
cancelPreparation.onclick = discardPreparation
preparation.oncancel = event => {
    event.preventDefault()
    discardPreparation()
}

const settings = document.querySelector<HTMLDialogElement>('#settings')!
const hudPreferences = setupHudPreferences(scene)

const quality = settings.querySelector<HTMLSelectElement>('#graphics select')!
quality.value = choice.quality
quality.onchange = async () => {
    const level = quality.value === 'compact' ? 'compact' : 'high'
    if (!await changeQuality(level, stand.renderer, session.area.track)) {
        quality.value = choice.quality
        describeSettings()
        return
    }
    choice.quality = session.area.quality = level
    describeSettings()
    saveQuality(level)
    stand.resize()
}

function describeSettings() {
    input.describe()
    element('graphics-menu').querySelector('small')!.textContent = quality.selectedOptions[0].text
    element('engineering-tab').querySelector('small')!.textContent = diagnostics ? 'Включён' : 'Выключен'
    element('home-engineering').textContent = diagnostics ? 'Выключить · F3' : 'Включить · F3'
}

setupSettingsNavigation(settings, mixer.monitor, () => {
    element('engineering-tab').hidden = !mainMenu.open
    describeSettings()
})
element('assist-panel').onchange = describeSettings

let rideName = ''
const continuation = element('continue')
function showHome() {
    if (session.pending || session.failed) return
    resumeOnClose = false
    pause()
    cancelInteriorView()
    mainMenu.showModal()
    element('engineering-settings').append(engineeringRuns)
    element('home-card').scrollTop = 0
    displayPauseMenu()
    continuation.hidden = !session.generation
    element('continue-action').textContent = session.finished ? 'Ещё раз' : 'Продолжить'
    element('continue-ride').textContent = rideName
    start.textContent = session.generation ? 'Новый заезд' : 'Ехать'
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
    if (session.pending || session.preparing) return
    leaveMenu()
    if (session.finished) togglePause()
    else session.starting = true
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
    if (!session.canLaunch) return
    if (next.kind === 'drive' ? !mainMenu.open : !diagnostics) return
    if (!session.paused) pause()
    session.preparing = true
    session.interrupted = false
    try {
        sound.enable()
        if (session.generation && !await confirmReplacement(title, next.kind === 'drive')) return
        const location = next.kind === 'drive' ? await prepareArea(choice, stand.renderer, session.area.track) : session.area
        if (!location) return
        if (session.failed) {
            if (location.track && location.track !== session.area.track) location.track.view.dispose()
            return
        }
        restart(next, location, !session.interrupted, mainMenu.open ? nextSetup : activeSetup)
    } finally {
        session.preparing = false
    }
}

async function reset(roll = 0, lift = 0, continueDriving = !session.paused || session.mode.kind !== 'drive') {
    if (session.mode.kind === 'replay') {
        if (!session.canLaunch) return
        const playing = !session.paused
        pause()
        session.interrupted = false
        if (!await confirmReplacement('Начать новый заезд', true)) {
            if (playing && !session.interrupted) resume()
            return
        }
        if (session.interrupted) continueDriving = false
    }
    const nextArea = roll || lift || session.mode.kind === 'trial' ? { ...parkingArea, quality: session.area.quality } : session.area
    restart({ kind: 'drive', roll, lift }, nextArea, continueDriving)
}

const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
replayButton.onclick = () => restart({ kind: 'replay' }, session.area, true)
const runs = document.querySelector<HTMLSelectElement>('#runs')!
runs.onchange = () => {
    if (!runs.value) return
    void launch({ kind: 'maneuver', index: Number(runs.value) }, runs.selectedOptions[0].text)
    runs.value = ''
    runs.blur()
}

let resumeOnClose = false
element('open-ffb-lab').onclick = () => {
    resumeOnClose = !session.paused
    pause()
    ffbLab.open()
    session.send({ type: 'torque', data: { type: 'frame' } })
}
ffbLab.dialog.onclose = () => {
    if (resumeOnClose) resume()
}
element('test-lanes').onclick = () => {
    resumeOnClose = !session.paused
    pause()
    trials.open()
}
trials.dialog.onclose = () => {
    if (trials.dialog.returnValue === 'start') {
        const next = { kind: 'trial' as const, ...trials.read() }
        if (session.finished && session.mode.kind === 'trial' && !mainMenu.open) restart(next, session.area, true)
        else void launch(next, 'Испытание · ' + next.speed + ' км/ч')
    } else if (trials.dialog.returnValue === 'drive') reset()
    else if (resumeOnClose) resume()
}
element('next-setup').onclick = () => {
    garage.open(nextSetup, true, frame ? 'Только для нового заезда. Текущий останется без изменений.'
        : 'Настройки применятся при старте заезда.')
}
element('setup').onclick = () => {
    const notice = !freeDrive(session.mode) ? 'Сценарий начнётся заново с новыми настройками.'
        : frame?.recordedSteps ? 'Заезд начнётся заново. Текущая запись повтора будет заменена.'
        : 'Заезд начнётся заново с новыми настройками.'
    garage.open(activeSetup, false, notice)
}
garage.dialog.onclose = () => {
    stand.showroom.endInspection()
    if (garage.dialog.returnValue !== 'apply') return
    if (mainMenu.open) nextSetup = garage.read()
    else restart(freeDrive(session.mode) ? { kind: 'drive' } : session.mode, session.area, true, garage.read())
}
element('pause').onclick = togglePause
element('open-pause').onclick = () => session.mode.kind === 'replay' ? openPauseMenu() : togglePause()
element('play-restart').onclick = () => restart(session.mode, session.area, true)
element('pause-hide').onclick = element('play-hide').onclick = toggleInterface
element('resume').onclick = togglePause
element('drive-again').onclick = element('play-drive').onclick = () => reset()
element('step').onclick = () => {
    liveForce.stop('Пошаговый режим')
    torque.stop('Пошаговый режим')
    if (!session.finished && !session.pending && !session.starting) {
        const data = sampleInput()
        if (!data) return
        sound.pause(true)
        session.paused = true
        clearInput()
        session.send({ type: 'singleStep', data })
    }
}
element('reset').onclick = () => reset(0, 0, true)
element('tilt').onclick = () => reset(Math.PI / 60)
element('drop').onclick = () => reset(0, .15)
mainMenu.oncancel = event => event.preventDefault()

const trialButton = document.querySelector<HTMLButtonElement>('#test-lanes')!
function allowStart() {
    start.hidden = trialButton.disabled = false
    runs.disabled = runs.options.length === 1
    if (!document.querySelector('dialog[open]:not(#start-screen)')) start.focus({ preventScroll: true })
}
start.onclick = () => launch({ kind: 'drive' }, locationName(choice.position))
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
    const playbackControls = session.mode.kind === 'replay' && pauseMenu.hidden && !session.pending && !session.starting
    if (code === 'KeyH' && !diagnostics && (playbackControls || !pauseMenu.hidden || scene.classList.contains('film'))) {
        return toggleInterface()
    }
    if (code === 'Escape' && scene.classList.contains('film') && element('force-stop').hidden) return restoreInterface()
    if (!pauseMenu.hidden && code === 'Escape' && element('force-stop').hidden) {
        if (session.mode.kind === 'replay') {
            menuRequested = false
            displayPauseMenu()
        } else if (!session.finished) resume()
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
    else if (!input.touchEnabled) button(code)
})
window.addEventListener('keyup', event => button(event.code, false))
function interruptDriving() {
    session.interrupted = true
    pauseForInterruption()
    input.interrupt()
}

window.addEventListener('blur', interruptDriving)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) interruptDriving()
})

function render(time: number) {
    requestAnimationFrame(render)
    if (session.failed) return
    if (mainMenu.open) {
        if (input.polling) sampleInput()
        stand.showroom.draw()
        return
    }
    if (!frame) return
    renderLoop.measure(time)
    sendCurrentInput()
    input.displayTouch(frame)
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
    renderLoop.draw(frame)
    if (session.starting) {
        session.starting = false
        resume()
    }
}

try {
    client.start(receive, failWorker)
    updateInput()
    showHome()
    void cameraControls.loadExterior()
    requestAnimationFrame(render)
} catch {
    failWorker()
}
