import { allowsVehicle } from '../world/tracks/access'
import type { Choice } from './trackLoader'
import { displayTrackButton, trackPosition } from '../ui/tracks/trackMenu'
import { selectedVehicle, vehicles, vehicleTitle } from '../vehicle/catalog'

const names = new Map(vehicles.map(profile => [profile.id, vehicleTitle(profile)]))
const here = selectedVehicle.id
export const embeddedVehicle = window.parent !== window && new URLSearchParams(location.search).has('vehicleHost')

export let vehicleActive = !embeddedVehicle
const activityListeners = new Set<(active: boolean) => void>()

export function subscribeVehicleActivity(listener: (active: boolean) => void) {
    activityListeners.add(listener)
    listener(vehicleActive)
}

function setVehicleActive(active: boolean) {
    if (active === vehicleActive) return
    vehicleActive = active
    for (const listener of activityListeners) listener(active)
}

type Stage = { dialog: HTMLDialogElement, frame: HTMLIFrameElement }

function createStage(id: string, track: string): Stage {
    const url = new URL(location.href)
    url.searchParams.set('vehicleHost', '1')
    url.searchParams.set('vehicle', id)
    url.searchParams.set('track', track)
    const frame = document.createElement('iframe')
    frame.title = names.get(id)!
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
    for (const [id, name] of names) {
        menu.add(new Option(name, id, id === here, id === here))
    }
    return menu
}

export function setupVehicleMenu(home: HTMLDialogElement,
    choice: Choice,
    hasDrive: () => boolean,
    endDrive: () => void) {

    if (import.meta.env.VITE_LOCAL_VEHICLE === '1') return

    const confirmation = document.querySelector<HTMLDialogElement>('#vehicle-confirm')!
    const loading = document.querySelector<HTMLDialogElement>('.vehicle-loading')!
    loading.oncancel = event => event.preventDefault()
    const title = loading.querySelector('h2')!
    const menu = createSelect()
    home.querySelector('.build-version')!.before(menu)
    const stages = new Map<string, Stage>()
    let active = here
    let pending: { id: string, track: string, timeout: number } | undefined

    function selectTrack(track: string) {
        choice.position = trackPosition(track)
        displayTrackButton(choice.position)
    }

    function finishSelection(failed = false) {
        if (!failed && hasDrive()) endDrive()
        loading.close()
        menu.value = here
        menu.selectedOptions[0].text = failed ? 'Не удалось загрузить автомобиль' : names.get(here)!
        if (failed) window.setTimeout(() => {
            if (!home.inert) menu.selectedOptions[0].text = names.get(here)!
        }, 3000)
    }

    function finishLoading(loaded: boolean) {
        if (!pending) return
        const { id, track, timeout } = pending
        clearTimeout(timeout)
        pending = undefined
        const previous = stages.get(active)
        const next = stages.get(id)
        if (previous) previous.frame.contentWindow!.postMessage({ type: 'vehicleDone', loaded }, location.origin)
        else finishSelection(!loaded)
        if (!loaded) {
            next?.dialog.remove()
            stages.delete(id)
            return
        }

        previous?.dialog.close()
        active = id
        setVehicleActive(active === here)
        const address = new URL(location.href)
        address.searchParams.set('vehicle', id)
        address.searchParams.set('track', track)
        history.replaceState(history.state, '', address)
        document.title = 'yaGonka · ' + names.get(id)
        if (next) {
            next.dialog.close()
            next.dialog.showModal()
            next.frame.contentWindow!.postMessage({ type: 'vehicleTrack', track }, location.origin)
            next.frame.focus()
        } else {
            selectTrack(track)
            menu.focus({ preventScroll: true })
        }
    }

    function switchVehicle(id: string, track: string) {
        if (pending || !names.has(id) || active === id) return
        pending = { id, track, timeout: window.setTimeout(() => finishLoading(false), 30000) }
        if (id === here || stages.has(id)) return finishLoading(true)

        const stage = createStage(id, track)
        stages.set(id, stage)
        document.body.append(stage.dialog)
        stage.dialog.show()
    }

    function confirmChange(id: string) {
        confirmation.querySelector('h2')!.textContent = 'Перейти на ' + names.get(id) + '?'
        confirmation.returnValue = 'cancel'
        return new Promise<boolean>(resolve => {
            confirmation.onclose = () => resolve(confirmation.returnValue === 'change')
            confirmation.showModal()
        })
    }

    menu.onchange = async () => {
        const id = menu.value
        if (id === here || !names.has(id)) return
        const track = choice.position === 'parking' || !allowsVehicle(choice.position.slug, id)
            ? 'parking' : choice.position.slug
        menu.value = here
        if (hasDrive() && !await confirmChange(id)) return
        title.textContent = names.get(id)!
        loading.showModal()
        if (embeddedVehicle) window.parent.postMessage({ type: 'vehicleSelect', id, track }, location.origin)
        else switchVehicle(id, track)
    }

    window.addEventListener('message', event => {
        const data = event.data
        if (embeddedVehicle) {
            if (event.source !== window.parent || event.origin !== location.origin) return
            if (data?.type === 'vehicleTrack') {
                selectTrack(data.track)
                setVehicleActive(true)
                menu.focus({ preventScroll: true })
            }
            if (data?.type === 'vehicleDone') {
                if (data.loaded) setVehicleActive(false)
                finishSelection(!data.loaded)
            }
            return
        }
        if (data?.type !== 'vehicleReady' && data?.type !== 'vehicleSelect') return
        for (const [id, stage] of stages) {
            if (event.origin !== location.origin || event.source !== stage.frame.contentWindow) continue
            if (data.type === 'vehicleReady' && pending?.id === id) finishLoading(data.loaded)
            if (data.type === 'vehicleSelect' && active === id) switchVehicle(data.id, data.track)
            return
        }
    })
}

export function notifyVehicleHost(loaded: boolean) {
    window.parent.postMessage({ type: 'vehicleReady', loaded }, location.origin)
}
