import { createEngineering } from './app/engineering'
import { createVibration } from './app/vibration'
import { setupVibrationSettings } from './ui/vibrationSettings'
import { simulationEvents } from './app/simulationEvents'
import { createDriveDisplay } from './app/driveDisplay'
import { setupVehicleMenu, updateVehicleAddress } from './app/vehicleMenu'
import { activateVehicle, prepareVehicleContext } from './vehicle/coupe'
import type { VehicleProfile } from './vehicle/profile'
import { customGrip, refreshVehicleSetup } from './vehicle/setup'
import { createDriveController } from './app/driveController'
import { createNavigation } from './app/navigation'
import { startGameUpdates } from './app/gameUpdate'
import { setupKeyboardShortcuts } from './app/keyboardShortcuts'
import { createCameraControls } from './app/cameraControls'
import { setupScreen } from './ui/screen'
import { revealHome } from './ui/startup'
import { createRenderLoop } from './app/renderLoop'
import { createInputController } from './app/inputController'
import { setupRoomActivity } from './app/roomActivity'
import { SimulationClient } from './app/simulationClient'
import { Session } from './app/session'
import { TimeAttack } from './scenarios/timeAttack'
import { createMixer } from './ui/mixer'
import { currentDrive, endDriveStats, recordFirstTrackLoad, recordGameEvent, startDriveStats } from './app/analytics'
import { Sound } from './audio/sound'
import { createGarage } from './ui/garage'
import { createKartTireReadings } from './ui/kartTireReadings'
import { setupLiveForcePanel } from './ui/diagnostics/liveForcePanel'
import { isPulse } from './ffb/liveForce'
import { Vector3 } from 'three'
import type { Display, FromSimulation, Interruption } from './simulation/simulationProtocol'
import { nowMs } from './simulation/clock'
import { FrameHistory } from './app/frameHistory'
import { updateInstruments } from './ui/instruments'
import { createStand } from './rendering/scene'
import type { ModelProgress } from './rendering/vehicle/gr86'
import { initialChoice, locationName, savePosition, trackPosition } from './ui/tracks/trackMenu'
import { activePromo } from './vehicle/catalog'
import { setupMultiplayerMenu } from './app/pairMenu'
import { setupRoomMenu } from './app/roomMenu'
import { setupPromoRoom } from './app/promoRoom'
import type { RoomSession } from './multiplayer/roomSession'
import { driverProfile, onDriverChange, refreshDriver } from './storage/driver'
import { paintHex } from './profile'

const choice = initialChoice()
const parkingArea = { position: 'parking' as const, track: undefined, quality: choice.quality }

const element = (id: string) => document.getElementById(id)!
const canvas = document.querySelector('canvas')!
const sound = new Sound(port => session.send({ type: 'audio', port }))
const vibrationSettings = setupVibrationSettings()
const vibration = vibrationSettings && createVibration(vibrationSettings)
if (vibration) window.addEventListener('blur', vibration.stop)
const stand = createStand(canvas, choice.quality)
declare const __GAME_VERSION__: string
const frameHistory = new FrameHistory()
const timeAttack = new TimeAttack()
const start = document.querySelector<HTMLButtonElement>('#start')!
const mixer = createMixer(sound)
const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
const replayError = document.querySelector<HTMLDialogElement>('#replay-error')!
const displayKartTires = createKartTireReadings(element('kart-tire-readings'))
const garage = createGarage(page => {
    stand.showroom.inspect(page === 'diff' ? 'rear' : page === 'tires' ? 'wheel' : 'body')
}, stand.showroom.setPaint)
const client = new SimulationClient()
onDriverChange(profile => {
    stand.setBodyColor(paintHex(profile.color))
    stand.showroom.setPaint(profile.color)
    client.setDriverProfile(profile)
})

const session = new Session(client, parkingArea)
const renderLoop = createRenderLoop(session, stand, timeAttack, sound, slot => client.opponentProfile(slot))
let frame: Display | undefined
let gameStarted = false

function ffbRestriction(): string | undefined {
    if (document.hidden || !document.hasFocus()) return 'Страница неактивна'
    if (document.querySelector('dialog[open]')) return 'Закройте диалог'
    if (session.mode.kind !== 'drive') return 'Повтор или испытание'
    if (session.paused || session.pending) return 'Заезд приостановлен'
    if (!input.wheelEnabled || !input.steeringConfirmed) return 'Назначьте и подтвердите ось руля'
}

const engineering = createEngineering(session, stand, {
    ffbRestriction, showError, pause: () => drive.pause(), resume: () => drive.resume(),
    reset: () => drive.reset(), pauseForInterruption: () => drive.pauseForInterruption(),
    startTrial(next) {
        if (session.finished && session.mode.kind === 'trial' && !mainMenu.open) restart(next, session.area, true)
        else void launch(next, 'Испытание: ' + next.speed + ' км/ч')
    },
    refresh(active) {
        restoreInterface()
        closePauseMenu()
        if (active && input.wheelEnabled) liveForce.redraw()
        if (document.querySelector('#settings[open]')) describeSettings()
        displayClock()
    }
})
const { stopTorque, toggleDiagnostics } = engineering

element('audio').addEventListener('click', () => {
    liveForce.stop('Настройки звука')
    stopTorque('Настройки звука')
})
const liveForce = setupLiveForcePanel(forceMode => {
    if (!input.wheelEnabled || !input.steeringConfirmed) return 'Назначьте и подтвердите ось руля'
    if (document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return 'Окно игры неактивно'
    if (session.pending || session.failed || session.mode.kind !== 'drive') return 'Нужен свободный заезд'
    if (isPulse(forceMode)) return session.paused ? undefined : 'Для импульса поставьте игру на паузу'
    if (session.paused) return 'Продолжите заезд'
    if (!input.wheelEnabled || !input.simucubeSteering) return 'Назначьте A0 Simucube 2 Pro и включите руль'
    return ffbRestriction()
})
const input = createInputController(session, liveForce, stopTorque, {
    button, pause: () => drive.pause(), pauseForInterruption: () => drive.pauseForInterruption(),
    describeSettings: () => navigation.describeSettings(), ffbRestriction,
    setWheelForceFeedback: engineering.setWheelForceFeedback,
    speed: () => frame?.instruments.speed ?? 0,
    diagnostics: () => engineering.active,
    closeGarage() { if (garage.dialog.open) garage.dialog.close() }
})
const { clearInput, updateInput, sampleInput, steeringSource } = input

function button(code: string, pressed = true) {
    if (!session.generation || session.pending || session.mode.kind !== 'drive' || session.paused) return
    if (pressed && client.room) multiplayerMenu.recordActivity()
    session.send({ type: 'button', data: { code, pressed } })
}

function sendCurrentInput() {
    const data = sampleInput()
    observeRoomAxes(client.room && !document.hidden ? data?.axes : undefined)
    if (data) session.send({ type: 'input', data })
}

setupScreen()

const display = createDriveDisplay(session, {
    get frame() { return frame },
    get fps() { return renderLoop.fps },
    get diagnostics() { return engineering.active },
    get touchEnabled() { return input.touchEnabled },
    get wheelEnabled() { return input.controllerEnabled },
    togglePause: () => drive.togglePause(),
    pause: () => drive.pause('menu'),
    startEngine: () => button('KeyI')
})
const { cameras, laps, displayTrip, displayClock, displayPauseMenu, requestEngineStart,
    toggleInterface, restoreInterface, closePauseMenu, openPauseMenu } = display
const cameraControls = createCameraControls(stand, canvas, cameras, restoreInterface, () => {
    navigation.allowStart()
    if (!mainMenu.inert) enableMultiplayer()
}, () => start.click())
const { cancelInteriorView } = cameraControls
function acceptDisplay(data: Display) {
    if (session.inRoom && !data.group) data = { ...data, results: undefined, timing: undefined, completedLap: undefined }
    currentDrive?.accept(data)
    if (data.replayElectronics) drive.displayReplayElectronics(data.replayElectronics)
    const finishStart = data.results ? nowMs() : undefined
    const previous = timeAttack.personalBest
    if (session.mode.kind === 'drive') timeAttack.accept(data)
    laps.accept(data, timeAttack, previous)
    if (finishStart !== undefined) frameHistory.recordFinish(nowMs() - finishStart)
    if (session.paused) displayTrip(data)
    frame = data
    engineering.accept(data)
    const current = renderLoop.accept(data)
    sound.append(data.first, data.signals, data.instruments, current.orientation, session.reflector)
    if (!session.paused && !session.pending && session.mode.kind === 'drive') {
        vibration?.play(data.signals, data.vibrationMasks, data.instruments.absActive)
    }
}

function startStats(room?: RoomSession, initialDistance = 0) {
    const track = session.track
    startDriveStats({
        track: track?.entry.slug ?? 'parking', input: steeringSource(), quality: track?.view.quality ?? 'default',
        shift: input.autoShift, clutch: input.autoClutch, setup: drive.setup
    }, room, initialDistance)
}

function ready(message: Extract<FromSimulation, { type: 'ready' }>) {
    const transition = session.accept(message.generation)
    if (!transition) return
    const { oldView, fromMenu } = transition
    frameHistory.reset()
    preparation.close()
    cancelInteriorView()
    updateInput()
    const track = session.track
    drive.applySetup(message.setup)
    if (session.mode.kind === 'drive') {
        const slug = track?.entry.slug ?? 'parking'
        void recordFirstTrackLoad(slug)
        if (session.multiplayer && !session.inRoom) endDriveStats('replace')
        else if (fromMenu || !currentDrive) startStats(transition.room)
        else currentDrive.restart()
    } else endDriveStats(session.mode.kind === 'replay' ? 'replay' : 'trial')
    const parking = session.parking
    renderLoop.resetMap()
    const experimental = customGrip(message.setup.kart)
    if (session.inRoom) timeAttack.start(session.timedTrack, fromMenu ? 'trackDay' : 'resetTrackDay', experimental)
    else timeAttack.start(session.multiplayer ? undefined : session.timedTrack, 'solo', experimental)
    stand.setArea(track?.view ?? (parking ? 'parking' : 'grid'), message.surface)
    const promoStart = fromMenu && session.mode === promoDrive
    stand.prepareOpponents(!!session.multiplayer, promoStart)
    multiplayerMenu.ready(fromMenu, transition.room)
    if (oldView && oldView !== session.area.track?.view) oldView.dispose()
    if (session.mode.kind === 'drive' && !session.multiplayer && !promoStart) savePosition(session.area.position)
    display.start(message)
    sound.reset()
    vibration?.stop()
    sound.pause(true)
    engineering.reset()
    stand.resetSmoke()
    acceptDisplay(message.data)
    stand.resetCamera(new Vector3().fromArray(message.data.instruments.center))
    if (!gameStarted) {
        gameStarted = true
        mixer.start()
        canvas.after(cameraControls.panel)
        recordGameEvent('game_start', {
            mode: session.inRoom ? 'room' : session.multiplayer ? 'invitation' : 'solo',
            track: track?.entry.slug ?? 'parking', quality: track?.view.quality ?? 'default',
            input: steeringSource(), model: cameraControls.model
        })
    }
    if (fromMenu) leaveMenu()
    displayClock()
    if (promoStart) promo.start()
}

function showError(reason: string,
    title = 'СИМУЛЯЦИЯ ПРИОСТАНОВЛЕНА',
    interruption?: Interruption) {

    const reportedMs = nowMs()
    console.error(title, reason, {
        version: __GAME_VERSION__, track: session.track?.entry.slug ?? 'parking',
        mode: session.mode.kind, input: steeringSource(), reportedMs, interruption,
        visibility: document.visibilityState, focused: document.hasFocus(),
        fps: renderLoop.fps, ...frameHistory.snapshot(interruption?.detectedMs ?? reportedMs),
        step: frame?.current.step, stepMs: frame?.stepMs, timing: frame?.timing,
        lastDisplayedDeltaMs: timeAttack.deltaMs, center: frame?.instruments.center,
        speedMps: frame?.instruments.speed
    })
    replayError.querySelector('small')!.textContent = title
    replayError.querySelector('p')!.textContent = import.meta.env.DEV && interruption && session.multiplayer
        ? `${reason}. Отставание физики ${Math.round(interruption.lagMs)} мс: Возраст ввода ${Math.round(interruption.inputAgeMs)} мс`
        : reason
    if (!replayError.open) replayError.showModal()
}

function failWorker() {
    if (session.failed) return
    promo.cancel()
    endDriveStats('worker_error')
    session.fail()
    pauseForInterruption()
    client.stop()
    preparation.close()
    mainMenu.close()
    replayError.querySelector('button')!.textContent = 'Перезагрузить'
    replayError.oncancel = event => event.preventDefault()
    replayError.onclose = () => location.reload()
    showError('Не удалось продолжить симуляцию. Перезагрузите страницу для повторного запуска.', 'ОШИБКА СИМУЛЯЦИИ')
}

const promoDrive = { kind: 'drive' } as const
const promo = setupPromoRoom(session, stand.releaseEntryMaterials, room => {
    const { slot, pit } = room.options
    session.attachRoom({ slot, pit, limit: room.room.limit })
    multiplayerMenu.ready(true, room)
    startStats(room, frame?.distance)
    timeAttack.start(session.timedTrack, 'trackDay', customGrip(drive.setup.kart))
    display.displayDriveMode()
})

const drive = createDriveController(session, choice, garage, stand, sound, {
    get diagnostics() { return engineering.active },
    get recordedSteps() { return frame?.recordedSteps ?? 0 },
    get rideName() { return display.rideName },
    get hasFrame() { return !!frame },
    sampleInput, clearInput, stopForce: liveForce.stop, stopTorque,
    preventPanelResume: engineering.preventPanelResume,
    restoreInterface, toggleInterface, openPauseMenu, closePauseMenu, displayPauseMenu, displayClock,
    cancelRoomEntry: promo.cancel,
    resetTiming() {
        frameHistory.reset()
        renderLoop.resetTiming()
    }
})
const { pauseForInterruption, resume, togglePause, restart, reset, launch,
    preparation } = drive

let checkGameUpdate: (() => void) | undefined
const navigation = createNavigation(session, stand, choice, {
    homeOpened: () => checkGameUpdate?.(),
    get diagnostics() { return engineering.active },
    get rideName() { return display.rideName },
    monitor: mixer.monitor, describeInput: input.describe, pauseForInterruption,
    cancelInteriorView, displayPauseMenu, togglePause, cancelRoomEntry: promo.cancel,
    startDrive: title => void launch({ kind: 'drive' }, title)
})
const { leaveMenu, describeSettings, showHome } = navigation

function endDrive() {
    endDriveStats('leave')
    const oldView = session.stop()
    frame = undefined
    displayKartTires(undefined)
    renderLoop.resetMap()
    timeAttack.start()
    stand.setArea('parking')
    stand.prepareOpponents()
    oldView?.dispose()
    sound.reset()
    engineering.reset()
    showHome()
}

const multiplayerMenu = setupMultiplayerMenu(client, session, (multiplayer, slug) => {
    const position = trackPosition(slug)
    void launch({ kind: 'drive', multiplayer }, locationName(position), position)
}, endDrive, display.displayIdleWarning)
const observeRoomAxes = setupRoomActivity(multiplayerMenu.recordActivity)
const requestRoomVehicle = setupVehicleMenu(mainMenu, choice, session, changeVehicle)
const roomMenu = setupRoomMenu(client, session, requestRoomVehicle, (slug, enter) => {
    const position = trackPosition(slug)
    return launch({ kind: 'drive' }, locationName(position), position, enter)
})

async function prepareVehicle(profile: VehicleProfile, report: ModelProgress, cancellation: AbortSignal) {
    const controller = new AbortController()
    const { signal } = controller
    let timeout: number | undefined
    try {
        cancellation.throwIfAborted()
        const cancelled = new Promise<never>((_, reject) => {
            cancellation.onabort = () => reject(cancellation.reason)
        })
        const context = prepareVehicleContext(profile)
        const model = stand.prepareVehicle(profile, report, signal).then(scene => {
            if (signal.aborted) scene.dispose()
            else {
                signal.addEventListener('abort', scene.dispose, { once: true })
                timeout = window.setTimeout(() => controller.abort(new Error('Симуляция не запустилась')), 30000)
            }
            return scene
        })
        const [scene, worker] = await Promise.race([
            Promise.all([model, client.prepareVehicle(profile, signal)]),
            cancelled
        ])
        cancellation.throwIfAborted()
        worker.assertReady()
        if (session.failed) throw new Error('Симуляция остановлена')
        signal.removeEventListener('abort', scene.dispose)
        return { context, scene, worker }
    } catch (error) {
        controller.abort()
        if (cancellation.aborted) return
        console.error('Не удалось подготовить автомобиль', profile.id, error)
    } finally {
        cancellation.onabort = null
        clearTimeout(timeout)
    }
}

async function changeVehicle(profile: VehicleProfile, report: ModelProgress, cancellation: AbortSignal) {
    const next = await prepareVehicle(profile, report, cancellation)
    if (!next) return false

    promo.cancel()
    void client.stopNetwork()
    if (session.generation) endDrive()
    activateVehicle(next.context)
    refreshVehicleSetup()
    next.worker.activate()
    next.scene.activate()
    refreshDriver()
    stand.setBodyColor(paintHex(driverProfile.color))
    stand.showroom.setPaint(driverProfile.color)
    cameraControls.refreshVehicle()
    drive.refreshVehicle()
    display.refreshVehicle()
    input.refreshVehicle()
    sound.refreshVehicle()
    multiplayerMenu.refreshVehicle()
    roomMenu.refreshVehicle()
    if (start.hidden) {
        navigation.allowStart()
        enableMultiplayer()
    }
    return true
}

let promoPending = activePromo
if (promoPending) updateVehicleAddress(promoPending.vehicleId, promoPending.track)

function enableMultiplayer() {
    multiplayerMenu.enable()
    roomMenu.enable()
    if (promoPending && session.canLaunch) {
        const position = trackPosition(promoPending.track)
        promoPending = undefined
        void launch(promoDrive, locationName(position), position)
    }
}

setupKeyboardShortcuts(session, {
    toggleDiagnostics, toggleInterface, restoreInterface, closeReplayMenu: closePauseMenu,
    resume, openPauseMenu, togglePause, requestEngineStart, reset, button,
    get diagnostics() { return engineering.active },
    get touchEnabled() { return input.touchEnabled },
    toggleCamera() {
        cancelInteriorView()
        stand.toggleFixedCamera()
    }
})

function interruptDriving() {
    pauseForInterruption()
    input.interrupt()
}

window.addEventListener('blur', interruptDriving)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) interruptDriving()
})

function render(time: number) {
    requestAnimationFrame(render)
    if (session.paused || session.pending) vibration?.stop()
    if (session.failed) return
    if (garage.dialog.open) displayKartTires(frame?.instruments.kartTires)
    if (mainMenu.open) {
        if (input.polling) sampleInput()
        stand.showroom.draw()
        return
    }
    if (!frame) return
    const startMs = nowMs()
    renderLoop.measure(time)
    sendCurrentInput()
    input.displayTouch(frame)
    displayClock()
    const { instruments } = frame
    garage.indicate(instruments.absActive, instruments.tcActive)
    updateInstruments(instruments, display.starterVisible)
    engineering.frame(time)
    renderLoop.draw(frame, time)
    if (session.multiplayer) multiplayerMenu.update(time, frame, engineering.active)
    if (!session.paused) frameHistory.record(startMs, frame, timeAttack.deltaMs)
    if (!stand.waitingForFirstFrame() && !client.preparingNetwork && session.takeStart()) resume()
}

try {
    const receive = simulationEvents(session, drive, engineering, liveForce, sound, {
        ready, acceptDisplay, clearInput, restoreInterface, showError
    })
    client.start(receive, failWorker)
    updateInput()
    showHome()
    const loading = cameraControls.loadExterior()
    if (activePromo) promo.prepare()
    void revealHome(mainMenu, canvas, loading, stand.showroom.draw)
        .then(() => {
            if (!start.hidden) enableMultiplayer()
            if (import.meta.env.PROD) checkGameUpdate = startGameUpdates(navigation.atHome)
            requestAnimationFrame(render)
        })
        .catch(failWorker)
} catch {
    failWorker()
}
