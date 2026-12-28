import type { Choice } from './trackLoader'
import { displayTrackButton, trackPosition } from '../ui/tracks/trackMenu'

declare const __VEHICLE_STANDS__: { port: number, name: string }[]

const stands = new Map<number, string>()
if (import.meta.env.DEV) {
    for (const { port, name } of __VEHICLE_STANDS__) stands.set(port, name)
}

function origin(port: number) {
    const url = new URL(location.origin)
    url.port = String(port)
    return url.origin
}

const here = Number(location.port)
const host = Number(new URLSearchParams(location.search).get('vehicleHost'))
export const embeddedVehicle = window.parent !== window && stands.has(host) && stands.has(here)

type Stage = { dialog: HTMLDialogElement, frame: HTMLIFrameElement }

function createStage(port: number, track: string): Stage {
    const url = new URL(origin(port))
    url.searchParams.set('vehicleHost', String(here))
    url.searchParams.set('track', track)
    const frame = document.createElement('iframe')
    frame.title = stands.get(port)!
    frame.allow = 'fullscreen; autoplay; gamepad; hid'
    frame.src = url.href
    const dialog = document.createElement('dialog')
    dialog.className = 'vehicle-stage'
    dialog.oncancel = event => event.preventDefault()
    dialog.append(frame)
    return { dialog, frame }
}

function createSelect() {
    const menu = document.createElement('select')
    menu.id = 'vehicle-menu'
    menu.title = 'Сменить автомобиль'
    for (const [port, name] of stands) {
        menu.add(new Option(name, String(port), port === here, port === here))
    }
    return menu
}

export function setupVehicleMenu(home: HTMLDialogElement, choice: Choice) {
    if (stands.size < 2 || !stands.has(here)) return

    const menu = createSelect()
    home.querySelector('.build-version')!.before(menu)
    const stages = new Map<number, Stage>()
    let active = here
    let pending: { port: number, track: string, timeout: number } | undefined

    function selectTrack(track: string) {
        choice.position = trackPosition(track)
        displayTrackButton(choice.position)
    }

    function finishSelection(failed = false) {
        home.inert = false
        menu.value = String(here)
        menu.selectedOptions[0].text = failed ? 'Стенд недоступен' : stands.get(here)!
        if (failed) window.setTimeout(() => {
            if (!home.inert) menu.selectedOptions[0].text = stands.get(here)!
        }, 3000)
    }

    function finishLoading(loaded: boolean) {
        if (!pending) return
        const { port, track, timeout } = pending
        clearTimeout(timeout)
        pending = undefined
        const previous = stages.get(active)
        const next = stages.get(port)
        if (previous) previous.frame.contentWindow!.postMessage({ type: 'vehicleDone', loaded }, origin(active))
        else finishSelection(!loaded)
        if (!loaded) {
            next?.dialog.remove()
            stages.delete(port)
            return
        }

        previous?.dialog.close()
        active = port
        if (next) {
            next.dialog.close()
            next.dialog.showModal()
            next.frame.contentWindow!.postMessage({ type: 'vehicleTrack', track }, origin(port))
            next.frame.focus()
        } else {
            selectTrack(track)
            menu.focus({ preventScroll: true })
        }
    }

    function switchVehicle(port: number, track: string) {
        if (pending || !stands.has(port) || active === port) return
        pending = { port, track, timeout: window.setTimeout(() => finishLoading(false), 30000) }
        if (port === here || stages.has(port)) return finishLoading(true)

        const stage = createStage(port, track)
        stages.set(port, stage)
        document.body.append(stage.dialog)
        stage.dialog.show()
    }

    menu.onchange = () => {
        const port = Number(menu.value)
        if (port === here) return
        const track = choice.position === 'parking' ? 'parking' : choice.position.slug
        menu.value = String(here)
        menu.selectedOptions[0].text = 'Загружаем…'
        home.inert = true
        if (embeddedVehicle) window.parent.postMessage({ type: 'vehicleSelect', port, track }, origin(host))
        else switchVehicle(port, track)
    }

    window.addEventListener('message', event => {
        const data = event.data
        if (embeddedVehicle) {
            if (event.source !== window.parent || event.origin !== origin(host)) return
            if (data?.type === 'vehicleTrack') selectTrack(data.track)
            if (data?.type === 'vehicleDone') finishSelection(!data.loaded)
            return
        }
        if (data?.type !== 'vehicleReady' && data?.type !== 'vehicleSelect') return
        for (const [port, stage] of stages) {
            if (event.origin !== origin(port) || event.source !== stage.frame.contentWindow) continue
            if (data.type === 'vehicleReady' && pending?.port === port) finishLoading(data.loaded)
            if (data.type === 'vehicleSelect' && active === port) switchVehicle(data.port, data.track)
            return
        }
    })
}

export function notifyVehicleHost(loaded: boolean) {
    window.parent.postMessage({ type: 'vehicleReady', loaded }, origin(host))
}
