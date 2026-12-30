import { vehicleTitle } from '../vehicle/catalog'
import { createPlayback } from '../ui/playback'
import { cancelPauseConfirmation } from '../ui/turnstile'
import { setupHudPreferences } from '../ui/hudPreferences'
import { LapPanel } from '../ui/lapPanel'
import { locationName } from '../ui/tracks/trackMenu'
import { coupe, vehicleProfile } from '../vehicle/coupe'
import { dt, stepsPerSecond } from '../simulation/clock'
import type { Display, FromSimulation } from '../simulation/simulationProtocol'
import { freeDrive, type Session } from './session'

const element = (id: string) => document.getElementById(id)!

type ScreenState = {
    readonly frame?: Display
    readonly fps: number
    readonly diagnostics: boolean
    readonly touchEnabled: boolean
    readonly wheelEnabled: boolean
    togglePause(): void
    pause(): void
    startEngine(): void
}

export function createDriveDisplay(session: Session, state: ScreenState) {
    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    function refreshVehicle() {
        const vehicleName = vehicleTitle(vehicleProfile)
        mainMenu.querySelector('h1')!.textContent = vehicleName.split(' · ')[0]
        element('site').closest('header')!.querySelector('h1')!.textContent = vehicleName
    }
    refreshVehicle()

    const scene = document.querySelector('section')!
    let menuRequested = false
    const pauseMenu = element('pause-menu')
    const cameras = document.querySelector<HTMLDetailsElement>('#cameras')!
    const playback = createPlayback(state.togglePause, rate => session.setPlaybackRate(rate))
    const idleWarning = element('room-idle-warning')
    const idleCountdown = element('room-idle-countdown')

    function displayIdleWarning(seconds: number | undefined) {
        if (seconds === undefined) {
            idleWarning.hidePopover?.()
            idleWarning.hidden = true
            return
        }

        idleCountdown.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
        if (!idleWarning.hidden) return
        idleWarning.hidden = false
        idleWarning.showPopover?.()
    }

    function restoreInterface() {
        if (scene.classList.contains('film')) toggleInterface()
    }

    function toggleInterface() {
        cameras.open = false
        scene.classList.toggle('film')
        displayPauseMenu()
    }

    function openPauseMenu() {
        menuRequested = true
        state.pause()
    }
    element('engineering-menu').onclick = openPauseMenu
    let rideName = ''
    const hudPreferences = setupHudPreferences(scene)
    function closePauseMenu() {
        menuRequested = false
        displayPauseMenu()
    }

    const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
    const mm = (value: number) => Math.round(value * 1000)

    const starter = document.querySelector<HTMLButtonElement>('#starter')!
    function requestEngineStart() {
        if (!session.paused && state.frame?.instruments.drive.canStartEngine) state.startEngine()
    }
    starter.onclick = requestEngineStart

    const laps = new LapPanel()

    element('key-hint').append(document.querySelector('.keys')!.cloneNode(true))

    function displayTrip(data: Display) {
        const seconds = Math.floor(data.current.step * dt)
        const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
        const distance = data.distance < 1000 ? Math.round(data.distance) + ' м' : (data.distance / 1000).toFixed(2) + ' км'
        element('trip').textContent = duration + ': ' + distance
    }

    function displayPauseMenu() {
        const frame = state.frame
        const automatic = !state.diagnostics && session.mode.kind !== 'replay'
        const visible = session.paused && !scene.classList.contains('film') && !session.starting && !session.pending && (automatic || menuRequested) && !session.failed && !mainMenu.open
        const hidden = !visible
        if (pauseMenu.hidden !== hidden) {
            pauseMenu.hidden = hidden
            if (hidden) cancelPauseConfirmation()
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
        const frame = state.frame
        if (!frame) return
        const replay = session.mode.kind !== 'drive'
        const { drive } = frame.instruments
        const steps = frame.current.step
        if (session.mode.kind === 'replay') playback.display(steps, frame.recordedSteps, session.paused, session.finished)
        starter.hidden = session.paused || replay || !drive.stalled
        starter.disabled = !drive.canStartEngine
        displayPauseMenu()
        element('pause').textContent = session.finished ? 'Ещё раз' : session.paused ? 'Продолжить' : 'Пауза'
        const mode = session.inRoom ? session.timedTrack ? 'TRACK DAY' : 'КОМНАТА'
            : frame.group ? 'ВТРОЁМ' : frame.pair ? 'ВДВОЁМ' : replay ? 'ПОВТОР' : 'ЗАПИСЬ'
        element('status').textContent = mode + (session.paused ? ': ПАУЗА' : `: ${stepsPerSecond} ГЦ`)
        replayButton.disabled = !!session.multiplayer || !frame.recordedSteps
        const showKeys = hudPreferences.keys ?? (!state.touchEnabled && !state.wheelEnabled)
        element('key-hint').hidden = session.paused || replay || !showKeys
        element('timer').textContent = (steps / stepsPerSecond).toFixed(3) + ' с'
        element('counter').textContent = 'Шаги ' + steps
        document.querySelector('output')!.textContent = [
            Math.round(state.fps) + ' FPS',
            'Шаг стенда ' + frame.stepMs.toFixed(3) + ' мс',
            'Отставание ' + frame.lagMs.toFixed(1) + ' мс'
        ].join('\n')
    }

    function displayDriveMode() {
        const replay = session.mode.kind === 'replay'
        const multiplayer = session.multiplayer
        if (multiplayer) {
            const mode = session.inRoom ? session.timedTrack ? 'Track Day' : 'Комната'
                : 'slot' in multiplayer ? 'Втроём' : 'Вдвоём'
            rideName = mode + ': ' + rideName
        }
        replayButton.hidden = !!multiplayer
        element('reset').textContent = replay ? 'За руль' : multiplayer ? 'Вернуться на старт' : 'Начать заново'
        element('home').hidden = !!multiplayer
        const trackDay = !!session.timedTrack && session.inRoom
        scene.classList.toggle('track-day', trackDay)
        laps.start(rideName, !!session.timedTrack && !multiplayer, replay, trackDay)
    }

    function start(message: Extract<FromSimulation, { type: 'ready' }>) {
        menuRequested = false
        const { track, parking } = session
        const free = freeDrive(session.mode)
        const replay = session.mode.kind === 'replay'
        scene.classList.toggle('replaying', replay)
        playback.show(replay, message.data.recordedSteps, session.playbackRate)
        element('open-pause').title = replay ? 'Меню: Esc' : 'Пауза: P'
        replayButton.textContent = replay ? 'С начала' : 'Посмотреть повтор'
        const title = free ? locationName(session.area.position) : message.title
        const names = { trial: 'Испытание', maneuver: 'Манёвр', replay: 'Повтор' }
        rideName = session.mode.kind === 'drive' ? title : names[session.mode.kind] + ': ' + title
        displayDriveMode()
        element('site').textContent = track?.entry.title.toUpperCase() ?? (parking ? 'ПАРКОВКА: 120 × 120 М' : 'СЕТКА: 1 М')
        const vehicleName = vehicleTitle(vehicleProfile)
        const dimensions = `база ${mm(coupe.wheelbase)} мм, колея ${mm(coupe.frontTrack)} / ${mm(coupe.rearTrack)} мм`
        element('size').textContent = session.mode.kind === 'trial' ? message.title
            : (track ? track.entry.title : parking ? 'Парковка' : 'Сетка 1 м') + ': ' + dimensions
        element('pause-location').textContent = vehicleName + '   /   ' + (session.mode.kind === 'drive' ? element('site').textContent : rideName)
        const back = element('drive-again')
        back.hidden = session.mode.kind === 'drive' || replay
        if (session.mode.kind !== 'drive') back.textContent = names[session.mode.kind] + ': За руль'
    }

    return {
        start, refreshVehicle, displayDriveMode, cameras, laps, displayTrip, displayClock, displayPauseMenu, requestEngineStart,
        toggleInterface, restoreInterface, closePauseMenu, openPauseMenu, displayIdleWarning,
        get rideName() { return rideName },
        get starterVisible() { return !starter.hidden }
    }
}
