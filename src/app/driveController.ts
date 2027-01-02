import { prepareArea, type Choice } from './trackLoader'
import { freeDrive, type Session, type Area } from './session'
import type { Mode, Input } from '../simulation/simulationProtocol'
import type { createStand } from '../rendering/scene'
import type { createGarage } from '../ui/garage'
import type { Sound } from '../audio/sound'
import type { RoomSession } from '../multiplayer/roomSession'
import { selectedVehicle } from '../vehicle/catalog'
import { defaultSetup, sameKartSetup, type Electronics, type VehicleSetup } from '../vehicle/setup'

const element = (id: string) => document.getElementById(id)!

type DriveActions = {
    readonly diagnostics: boolean
    readonly recordedSteps: number
    readonly rideName: string
    readonly hasFrame: boolean
    sampleInput(): Input | undefined
    clearInput(): void
    stopForce(reason: string): void
    stopTorque(reason: string): void
    preventPanelResume(): void
    restoreInterface(): void
    toggleInterface(): void
    openPauseMenu(): void
    closePauseMenu(): void
    displayPauseMenu(): void
    displayClock(): void
    cancelRoomEntry(): void
    resetTiming(): void
}

export function createDriveController(session: Session,
    choice: Choice,
    garage: ReturnType<typeof createGarage>,
    stand: ReturnType<typeof createStand>,
    sound: Sound,
    actions: DriveActions) {

    const { restoreInterface, toggleInterface, openPauseMenu, displayPauseMenu, displayClock, sampleInput, clearInput } = actions
    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    const replayButton = document.querySelector<HTMLButtonElement>('#replay')!
    const setups = new Map<string, VehicleSetup>()
    let nextSetup = defaultSetup
    let activeSetup = nextSetup
    garage.display(nextSetup)

    function pause(source: 'menu' | 'stop' = 'stop') {
        restoreInterface()
        actions.stopForce('Пауза')
        actions.stopTorque('Пауза')
        clearInput()
        session.pause(source === 'menu' && !document.hidden && document.hasFocus())
        sound.pause(true)
        displayClock()
    }

    function pauseForInterruption() {
        actions.preventPanelResume()
        pause()
    }

    function resume() {
        actions.stopForce('Возобновление заезда')
        if (!session.canResume || mainMenu.open || document.querySelector('dialog[open]')) return
        if (document.hidden || !document.hasFocus()) return
        const data = sampleInput()
        if (!data) return
        restoreInterface()
        sound.pause(false)
        session.resume(data)
        actions.closePauseMenu()
        actions.resetTiming()
    }

    function togglePause() {
        if (!session.canLaunch || mainMenu.open) return
        if (session.finished) restart(session.mode, session.area, true)
        else if (session.paused) resume()
        else pause('menu')
    }

    function restart(next: Mode,
        location: Area,
        continueDriving: boolean,
        vehicle = activeSetup,
        room?: RoomSession) {

        if (next.kind === 'replay' && session.multiplayer) return
        if (!session.canLaunch) return
        actions.cancelRoomEntry()
        if (session.generation) pause()
        session.prepare(next, location, vehicle, continueDriving, mainMenu.open, room)
        cancelPreparation.hidden = false
        preparation.showModal()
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

    const replace = document.querySelector<HTMLDialogElement>('#replace')!
    function confirmReplacement(title: string, replaceRecording: boolean) {
        replace.querySelector('p')!.textContent = title + '. Текущий заезд «' + actions.rideName +
            '» будет завершён. Продолжить его после запуска не получится.' +
            (replaceRecording && actions.recordedSteps ? ' Запись повтора будет заменена.' : '')
        replace.returnValue = ''
        return new Promise<boolean>(resolve => {
            replace.onclose = () => resolve(replace.returnValue === 'yes')
            replace.showModal()
        })
    }

    async function launch(next: Mode,
        title: string,
        position = choice.position,
        enterRoom?: (pitCount?: number) => Promise<{ room: RoomSession, botLine?: Float32Array }>) {

        if (next.kind === 'drive' ? !mainMenu.open : !actions.diagnostics) return
        if (!session.canLaunch) return
        if (!session.paused) pause()
        const selection = session.beginSelection()
        if (!selection) return
        let location: Area | undefined
        let room: RoomSession | undefined
        try {
            sound.enable()
            if (session.generation && !await confirmReplacement(title, next.kind === 'drive')) return
            location = next.kind === 'drive' ? await prepareArea({ position, quality: choice.quality }, stand.renderer, session.area.track) : session.area
            if (!location || session.failed) return
            if (enterRoom) {
                const admission = await enterRoom(location.track?.start.pitStarts.length)
                room = admission.room
                const { slot, pit } = room.options
                next = { kind: 'drive', multiplayer: { slot, pit, limit: room.room.limit, botLine: admission.botLine } }
            }
        } finally {
            session.endSelection(selection)
            if (session.failed || enterRoom && !room) {
                if (location?.track && location.track !== session.area.track) location.track.view.dispose()
                await room?.close()
            }
        }
        if (!session.failed) restart(next, location, !selection.interrupted, mainMenu.open ? nextSetup : activeSetup, room)
    }

    async function reset(roll = 0, lift = 0, continueDriving = !session.paused || session.mode.kind !== 'drive') {
        if (session.mode.kind === 'replay') {
            if (!session.canLaunch) return
            const playing = !session.paused
            pause()
            const selection = session.beginSelection()
            if (!selection) return
            const confirmed = await confirmReplacement('Начать новый заезд', true)
                .finally(() => session.endSelection(selection))
            if (!confirmed) {
                if (playing && !selection.interrupted) resume()
                return
            }
            if (selection.interrupted) continueDriving = false
        }
        if (session.multiplayer && !roll && !lift) {
            restart(session.mode, session.area, continueDriving)
            return
        }
        const nextArea = roll || lift || session.mode.kind === 'trial' ? { position: 'parking' as const, track: undefined, quality: session.area.quality } : session.area
        restart({ kind: 'drive', roll, lift }, nextArea, continueDriving)
    }

    replayButton.onclick = () => restart({ kind: 'replay' }, session.area, true)
    const runs = document.querySelector<HTMLSelectElement>('#runs')!
    runs.onchange = () => {
        if (!runs.value) return
        void launch({ kind: 'maneuver', index: Number(runs.value) }, runs.selectedOptions[0].text)
        runs.value = ''
        runs.blur()
    }

    function canContinueWith(setup: VehicleSetup) {
        return session.mode.kind === 'drive' && !session.finished &&
            setup.differential === activeSetup.differential && setup.pressure === activeSetup.pressure &&
            setup.rearPressure === activeSetup.rearPressure &&
            sameKartSetup(setup.kart, activeSetup.kart) &&
            setup.lsdPreload === activeSetup.lsdPreload && setup.lsdDrive === activeSetup.lsdDrive &&
            setup.lsdCoast === activeSetup.lsdCoast
    }

    function electronicsChanged({ abs, tc, tcStrength }: Electronics) {
        return abs !== activeSetup.abs || tc !== activeSetup.tc || tcStrength !== activeSetup.tcStrength
    }

    element('next-setup').onclick = () => {
        garage.open(nextSetup, true, actions.hasFrame ? 'Цвет изменится и в текущем заезде. Настройки машины — со следующего старта.'
            : 'Настройки применятся при старте заезда.')
    }
    element('setup').onclick = () => {
        const notice = !freeDrive(session.mode) ? 'Сценарий начнётся заново с новыми настройками.'
            : actions.recordedSteps ? 'Заезд начнётся заново. Текущая запись повтора будет заменена.'
            : 'Заезд начнётся заново с новыми настройками.'
        garage.open(activeSetup, false, notice, canContinueWith)
    }
    garage.dialog.onclose = () => {
        stand.showroom.endInspection()
        if (garage.dialog.returnValue !== 'apply') return
        const setup = garage.read()
        if (mainMenu.open) {
            nextSetup = setup
            setups.set(selectedVehicle.id, setup)
        } else if (canContinueWith(setup)) {
            if (electronicsChanged(setup)) {
                const { abs, tc, tcStrength } = setup
                session.send({ type: 'electronics', abs, tc, tcStrength })
                applySetup(setup)
            }
            resume()
        } else {
            restart(session.mode.kind === 'replay' ? { kind: 'drive' } : session.mode, session.area, true, setup)
        }
    }
    element('pause').onclick = togglePause
    element('open-pause').onclick = () => session.mode.kind === 'replay' ? openPauseMenu() : togglePause()
    element('play-restart').onclick = () => restart(session.mode, session.area, true)
    element('pause-hide').onclick = element('play-hide').onclick = toggleInterface
    element('resume').onclick = togglePause
    element('drive-again').onclick = element('play-drive').onclick = () => reset()
    element('step').onclick = () => {
        actions.stopForce('Пошаговый режим')
        actions.stopTorque('Пошаговый режим')
        if (session.generation && !session.finished && session.canLaunch) {
            const data = sampleInput()
            if (!data) return
            sound.pause(true)
            clearInput()
            session.step(data)
        }
    }
    element('reset').onclick = () => reset(0, 0, true)
    element('tilt').onclick = () => reset(Math.PI / 60)
    element('drop').onclick = () => reset(0, .15)

    function applySetup(setup: VehicleSetup) {
        activeSetup = setup
        garage.display(setup)
    }

    function refreshVehicle() {
        nextSetup = setups.get(selectedVehicle.id) ?? defaultSetup
        applySetup(nextSetup)
    }

    function displayReplayElectronics(settings: Electronics) {
        if (electronicsChanged(settings)) applySetup({ ...activeSetup, ...settings })
    }

    return { pause, pauseForInterruption, resume, togglePause, restart, reset, launch,
        applySetup, refreshVehicle, displayReplayElectronics, discardPreparation, preparation, cancelPreparation,
        get setup() { return activeSetup } }
}
