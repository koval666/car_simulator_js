import type { Session } from './session'
import { engineeringAvailable } from './engineering'
import type { createStand } from '../rendering/scene'
import { changeQuality, type Choice } from './trackLoader'
import { displayTrackButton, locationName, requestTrackChoice, saveQuality, showPersonalRecords } from '../ui/tracks/trackMenu'
import { setupSettingsNavigation } from '../ui/settingsNavigation'

const element = (id: string) => document.getElementById(id)!

declare const __VEHICLE_STANDS__: { port: number, name: string }[]

function createVehicleMenu(choice: Choice) {
    const menu = document.createElement('select')
    menu.id = 'vehicle-menu'
    menu.title = 'Сменить автомобиль'
    const current = Number(location.port)
    for (const { port, name } of __VEHICLE_STANDS__) {
        menu.add(new Option(name, String(port), port === current, port === current))
    }
    menu.onchange = () => {
        const target = new URL(location.origin)
        target.port = menu.value
        menu.value = String(current)
        if (target.origin === location.origin) return
        target.searchParams.set('track', choice.position === 'parking' ? 'parking' : choice.position.slug)
        location.assign(target)
    }
    return menu
}

type Navigation = {
    readonly diagnostics: boolean
    readonly rideName: string
    monitor(visible: boolean): void
    describeInput(): void
    pauseForInterruption(): void
    cancelInteriorView(): void
    displayPauseMenu(): void
    togglePause(): void
    startDrive(title: string): void
}

export function createNavigation(session: Session,
    stand: ReturnType<typeof createStand>,
    choice: Choice,
    actions: Navigation) {

    const { pauseForInterruption, cancelInteriorView, displayPauseMenu, togglePause } = actions
    const mainMenu = document.querySelector<HTMLDialogElement>('#start-screen')!
    const start = document.querySelector<HTMLButtonElement>('#start')!
    const runs = document.querySelector<HTMLSelectElement>('#runs')!
    const engineeringRuns = element('engineering-runs')
    const settings = document.querySelector<HTMLDialogElement>('#settings')!

    if (import.meta.env.DEV && __VEHICLE_STANDS__.length > 1
        && __VEHICLE_STANDS__.some(entry => entry.port === Number(location.port))) {
        mainMenu.querySelector('.build-version')!.before(createVehicleMenu(choice))
    }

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
        stand.setQuality(level)
        describeSettings()
        saveQuality(level)
        stand.resize()
    }

    function describeSettings() {
        actions.describeInput()
        element('graphics-menu').querySelector('small')!.textContent = quality.selectedOptions[0].text
        element('engineering-tab').querySelector('small')!.textContent = actions.diagnostics ? 'Включён' : 'Выключен'
        element('home-engineering').textContent = actions.diagnostics ? 'Выключить: F3' : 'Включить: F3'
    }

    setupSettingsNavigation(settings, actions.monitor, () => {
        element('engineering-tab').hidden = !engineeringAvailable || !mainMenu.open
        describeSettings()
    })
    element('assist-panel').onchange = describeSettings

    const continuation = element('continue')
    const modes = element('ride-modes')
    const solo = element('solo-actions')
    const soloButton = element('solo-open')

    function showModes() {
        modes.hidden = false
        solo.hidden = true
        element('home-card').scrollTop = 0
        if (!mainMenu.inert) (continuation.hidden ? soloButton : continuation).focus({ preventScroll: true })
    }

    soloButton.onclick = () => {
        modes.hidden = true
        solo.hidden = false
        start.focus({ preventScroll: true })
    }
    element('modes-back').onclick = showModes
    element('home-records').onclick = showPersonalRecords

    function showHome() {
        if (session.pending || session.failed) return
        pauseForInterruption()
        cancelInteriorView()
        mainMenu.showModal()
        element('engineering-settings').append(engineeringRuns)
        displayPauseMenu()
        continuation.hidden = !session.generation
        showModes()
        element('continue-action').textContent = session.finished ? 'Ещё раз' : 'Продолжить'
        element('continue-ride').textContent = actions.rideName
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
        if (!session.canLaunch) return
        leaveMenu()
        if (session.finished) togglePause()
        else session.startAfterFrame()
        displayPauseMenu()
    }
    element('tracks').onclick = async () => {
        const selected = await requestTrackChoice(choice.position)
        if (!selected) return
        choice.position = selected
        displayTrackButton(selected)
    }

    mainMenu.oncancel = event => {
        event.preventDefault()
        if (!solo.hidden) showModes()
    }

    const trialButton = document.querySelector<HTMLButtonElement>('#test-lanes')!
    function allowStart() {
        start.hidden = trialButton.disabled = false
        runs.disabled = runs.options.length === 1
        if (!document.querySelector('dialog[open]:not(#start-screen)')) soloButton.focus({ preventScroll: true })
    }
    start.onclick = () => actions.startDrive(locationName(choice.position))

    return { showHome, leaveMenu, describeSettings, allowStart }
}
