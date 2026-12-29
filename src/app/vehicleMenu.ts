import type { Choice } from './trackLoader'
import type { Session } from './session'
import { displayTrackButton, trackForVehicle, trackPosition } from '../ui/tracks/trackMenu'
import { selectedVehicle, vehicles, vehicleTitle } from '../vehicle/catalog'
import type { VehicleProfile } from '../vehicle/profile'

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

export function setupVehicleMenu(home: HTMLDialogElement,
    choice: Choice,
    session: Session,
    changeVehicle: (profile: VehicleProfile) => Promise<boolean>) {

    if (import.meta.env.VITE_LOCAL_VEHICLE === '1') return

    const confirmation = document.querySelector<HTMLDialogElement>('#vehicle-confirm')!
    const loading = document.querySelector<HTMLDialogElement>('.vehicle-loading')!
    loading.oncancel = event => event.preventDefault()
    const title = loading.querySelector('h2')!
    const menu = createSelect()
    home.querySelector('.build-version')!.before(menu)
    let notice: number | undefined

    function confirmChange(name: string) {
        confirmation.querySelector('h2')!.textContent = 'Перейти на ' + name + '?'
        confirmation.returnValue = 'cancel'
        return new Promise<boolean>(resolve => {
            confirmation.onclose = () => resolve(confirmation.returnValue === 'change')
            confirmation.showModal()
        })
    }

    menu.onchange = async () => {
        const profile = vehicles.find(item => item.id === menu.value)
        menu.value = selectedVehicle.id
        if (!profile || profile === selectedVehicle) return
        const selection = session.beginSelection()
        if (!selection) return
        clearTimeout(notice)
        const current = menu.selectedOptions[0]
        current.text = vehicleTitle(selectedVehicle)
        try {
            const name = vehicleTitle(profile)
            if (session.generation && !await confirmChange(name)) return
            const track = trackForVehicle(choice.position, profile.id)
            title.textContent = name
            loading.showModal()
            if (!await changeVehicle(profile)) {
                current.text = 'Не удалось загрузить автомобиль'
                notice = window.setTimeout(() => current.text = vehicleTitle(selectedVehicle), 3000)
                return
            }

            choice.position = trackPosition(track)
            displayTrackButton(choice.position)
            menu.value = profile.id
            const address = new URL(location.href)
            address.searchParams.delete('promo')
            address.searchParams.set('vehicle', profile.id)
            address.searchParams.set('track', track)
            history.replaceState(history.state, '', address)
            document.title = 'yaGonka · ' + name
        } finally {
            session.endSelection(selection)
            loading.close()
            menu.focus({ preventScroll: true })
        }
    }
}
