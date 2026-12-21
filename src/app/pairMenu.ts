import { canStartPair, createPairInvitation, invitedPair } from '../multiplayer/availability'
import type { PairTrack } from '../multiplayer/types'
import type { Display } from '../simulation/simulationProtocol'
import type { SimulationClient } from './simulationClient'
import type { Session } from './session'

type Role = 'host' | 'guest'

export function setupPairMenu(client: SimulationClient,
    session: Session,
    launch: (role: Role, track: PairTrack) => void) {
    const button = document.querySelector<HTMLButtonElement>('#pair-open')!
    const menu = document.querySelector<HTMLDialogElement>('#pair-menu')!
    const link = document.querySelector<HTMLInputElement>('#pair-link')!
    const copy = document.querySelector<HTMLButtonElement>('#pair-copy')!
    const notice = document.getElementById('pair-notice')!
    const hud = document.getElementById('pair-status')!
    const enter = document.querySelector<HTMLButtonElement>('#pair-enter')!
    const leave = document.querySelector<HTMLButtonElement>('#pair-leave')!
    const route = document.querySelector<HTMLSelectElement>('#pair-track')!
    const details = document.getElementById('pair-details')!
    let guest = invitedPair()
    let track: PairTrack = 'kazan'
    let room = ''
    let nextUpdate = 0

    function selectTrack() {
        track = guest?.track ?? (route.value === 'bridge' ? 'bridge' : 'kazan')
        route.value = track
        route.disabled = !!guest
        details.textContent = track === 'bridge'
            ? 'Восьмёрка · 610 м. Хост стартует под мостом, гость на верхней дороге.'
            : 'Race · 3476 м. Обе машины стартуют на прямой с интервалом 12 м.'
        if (guest) {
            room = guest.room
            notice.textContent = 'Вас пригласили в заезд. Вы за рулём второй GR86.'
            enter.textContent = 'Присоединиться'
        } else {
            const invitation = createPairInvitation(track)
            room = invitation.room
            link.value = invitation.url
            notice.textContent = 'Передайте ссылку второму водителю и выезжайте на трассу.'
            enter.textContent = 'На трассу'
        }
        link.hidden = copy.hidden = !!guest
        copy.textContent = 'Скопировать ссылку'
    }

    function open() {
        if (!session.canLaunch || menu.open) return
        selectTrack()
        menu.showModal()
    }

    route.onchange = selectTrack
    button.onclick = open
    copy.onclick = async () => {
        try {
            await navigator.clipboard.writeText(link.value)
            copy.textContent = 'Ссылка скопирована'
        } catch {
            link.select()
            copy.textContent = 'Скопируйте выделенную ссылку'
        }
    }
    link.onclick = () => link.select()
    enter.onclick = () => {
        menu.close()
        launch(guest ? 'guest' : 'host', track)
    }
    leave.onclick = () => {
        client.stopPair()
        location.replace(location.pathname + location.search)
    }

    function enable() {
        if (!canStartPair()) return
        button.hidden = false
        if (guest) open()
    }

    function ready(fromMenu: boolean) {
        const role = session.pair
        hud.hidden = leave.hidden = !role
        if (!role) {
            client.stopPair()
            return
        }
        if (!fromMenu) return
        if (guest) {
            history.replaceState(null, '', location.pathname + location.search)
            guest = undefined
        }
        hud.textContent = 'Подключение…'
        void client.startPair({ role, room, track }, message => {
            hud.textContent = message
            nextUpdate = 0
        })
    }

    function update(time: number, frame: Display) {
        if (hud.hidden || time < nextUpdate) return
        nextUpdate = time + 250
        const stats = client.pairStats()
        const pair = frame.pair
        if (!stats?.connected || !pair) return
        const state = !pair.remote ? 'Ждём соперника' : pair.ghost ? 'Призрак' : 'В заезде'
        const distance = pair.gap === null ? '' : ' · ' + pair.gap.toFixed(1) + ' м'
        const ping = stats.rttMs === null ? '' : ' · ' + Math.round(stats.rttMs) + ' мс'
        const contacts = pair.contacts ? ' · Касания ' + pair.contacts : ''
        hud.textContent = state + distance + ping + contacts
    }

    return { enable, ready, update }
}
