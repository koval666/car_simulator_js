import type { Choice } from './trackLoader'
import type { Session } from './session'
import { displayTrackButton, trackForVehicle, trackPosition } from '../ui/tracks/trackMenu'
import { selectedVehicle, vehicles, vehicleTitle } from '../vehicle/catalog'
import type { VehicleProfile } from '../vehicle/profile'
import { startModelProgress } from '../ui/modelLoading'
import type { ModelProgress } from '../rendering/vehicle/gr86'

function createSelect() {
    const menu = document.createElement('select')
    menu.id = 'vehicle-menu'
    menu.title = 'Сменить автомобиль'
    for (const profile of vehicles) {
        const selected = profile === selectedVehicle
        menu.add(new Option(vehicleTitle(profile), profile.id, selected, selected))
    }
    return menu
}

export function updateVehicleAddress(vehicleId: string, track: string) {
    const address = new URL(location.href)
    address.searchParams.delete('promo')
    address.searchParams.set('vehicle', vehicleId)
    address.searchParams.set('track', track)
    history.replaceState(history.state, '', address)
}

export function setupVehicleMenu(home: HTMLDialogElement,
    choice: Choice,
    session: Session,
    changeVehicle: (profile: VehicleProfile, report: ModelProgress, cancellation: AbortSignal) => Promise<boolean>) {

    if (import.meta.env.VITE_LOCAL_VEHICLE === '1') return async () => false

    const confirmation = document.querySelector<HTMLDialogElement>('#vehicle-confirm')!
    const loading = document.querySelector<HTMLDialogElement>('.vehicle-loading')!
    const cancel = loading.querySelector('button')!
    const title = loading.querySelector('h2')!
    const menu = createSelect()
    home.querySelector('.build-version')!.before(menu)
    let notice: number | undefined

    type Room = { name: string, track: string, vehicleId: string }

    function confirmChange(name: string, room?: Room) {
        confirmation.querySelector('h2')!.textContent = 'Перейти на ' + name + '?'
        const warning = session.generation ? 'Текущий заезд завершится. Продолжить его будет нельзя.' : ''
        confirmation.querySelector('p')!.textContent = room
            ? 'Для входа в комнату «' + room.name + '» нужна машина хоста. ' + warning
            : warning
        confirmation.querySelector('button[value=change]')!.textContent = room ? 'Сменить и войти' : 'Сменить машину'
        confirmation.returnValue = 'cancel'
        return new Promise<boolean>(resolve => {
            confirmation.onclose = () => resolve(confirmation.returnValue === 'change')
            confirmation.showModal()
        })
    }

    async function requestChange(profile: VehicleProfile, room?: Room) {
        const selection = session.beginSelection()
        if (!selection) return false
        clearTimeout(notice)
        const current = menu.selectedOptions[0]
        current.text = vehicleTitle(selectedVehicle)
        try {
            const name = vehicleTitle(profile)
            if ((room || session.generation) && !await confirmChange(name, room)) return false
            const track = room?.track ?? trackForVehicle(choice.position, profile.id)
            const position = trackPosition(track)
            title.textContent = name
            const report = startModelProgress(loading, 'exterior')
            const controller = new AbortController()
            cancel.onclick = () => controller.abort()
            loading.oncancel = event => {
                event.preventDefault()
                controller.abort()
            }
            loading.showModal()
            if (!await changeVehicle(profile, report, controller.signal)) {
                if (controller.signal.aborted) return false
                const error = 'Не удалось загрузить автомобиль'
                if (room) throw new Error(error)
                current.text = error
                notice = window.setTimeout(() => current.text = vehicleTitle(selectedVehicle), 3000)
                return false
            }

            choice.position = position
            displayTrackButton(position)
            menu.value = profile.id
            updateVehicleAddress(profile.id, track)
            document.title = 'yaGonka · ' + name
            return true
        } finally {
            session.endSelection(selection)
            cancel.onclick = loading.oncancel = null
            loading.close()
            if (!room) menu.focus({ preventScroll: true })
        }
    }

    menu.onchange = () => {
        const profile = vehicles.find(item => item.id === menu.value)
        menu.value = selectedVehicle.id
        if (profile && profile !== selectedVehicle) void requestChange(profile)
    }

    return async function requestRoomVehicle(room: Room) {
        const profile = vehicles.find(item => item.id === room.vehicleId)
        if (!profile) throw new Error('Машина комнаты недоступна в этой версии игры.')
        return profile === selectedVehicle || requestChange(profile, room)
    }
}
