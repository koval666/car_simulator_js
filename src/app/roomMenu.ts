import { canStartRooms } from '../multiplayer/availability'
import { maxRoomSize } from '../multiplayer/groupTypes'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { addTrackOptions, locationName, trackPosition } from '../ui/tracks/trackMenu'
import type { RoomListing, RoomSession } from '../multiplayer/roomSession'
import type { PairTrack } from '../multiplayer/types'
import type { Session } from './session'
import type { SimulationClient } from './simulationClient'

type Admission = (signal: AbortSignal) => Promise<RoomSession>

function roomRow(room: RoomListing,
    current: boolean,
    ping: number | null | undefined,
    join: () => void) {

    const row = document.createElement('li')
    const summary = document.createElement('div')
    const name = document.createElement('b')
    name.textContent = room.name
    const track = locationName(trackPosition(room.track))
    const seats = room.slots.length + '/' + room.limit
    const drivers = room.slots.map(slot => '№' + (slot + 1) + (slot === room.host ? ' (хост)' : ''))
    const latency = ping == null ? '' : ' · ' + Math.round(ping) + ' мс'
    summary.append(name, track + ' · ' + seats + latency, document.createElement('br'), drivers.join(', '))

    const full = room.slots.length >= room.limit
    const button = document.createElement('button')
    button.disabled = current || full
    button.textContent = current ? 'Вы здесь' : full ? 'Нет мест' : 'Войти'
    button.onclick = join
    row.append(summary, button)
    return row
}

export function setupRoomMenu(client: SimulationClient,
    session: Session,
    launch: (track: PairTrack, enter: () => Promise<RoomSession>) => Promise<void>) {
    setupDriverButton('rooms-driver')
    const open = document.querySelector<HTMLButtonElement>('#rooms-open')!
    const menu = document.querySelector<HTMLDialogElement>('#rooms-menu')!
    const back = document.querySelector<HTMLButtonElement>('#rooms-back')!
    const controls = menu.querySelector('fieldset')!
    const status = document.getElementById('rooms-status')!
    const refresh = document.querySelector<HTMLButtonElement>('#rooms-refresh')!
    const filter = document.querySelector<HTMLSelectElement>('#rooms-filter')!
    const available = document.querySelector<HTMLInputElement>('#rooms-available')!
    const list = document.getElementById('room-list')!
    const form = document.querySelector<HTMLFormElement>('#room-form')!
    const name = document.querySelector<HTMLInputElement>('#room-name')!
    const route = document.querySelector<HTMLSelectElement>('#room-track')!
    const capacity = document.querySelector<HTMLSelectElement>('#room-limit')!
    for (let size = 2; size <= maxRoomSize; size++) {
        const label = size + (size < 5 ? ' водителя' : ' водителей')
        capacity.add(new Option(label, String(size), size === 3, size === 3))
    }
    addTrackOptions(filter)
    addTrackOptions(route, 'kazan')

    let entries: RoomListing[] | undefined
    let expiry: number | undefined
    let attempt: AbortController | undefined

    function showRooms() {
        clearTimeout(expiry)
        list.replaceChildren()
        if (!entries || !menu.open) return
        const now = Date.now()
        entries = entries.filter(room => room.expires * 1000 > now)
        let expires = Infinity
        for (const room of entries) {
            expires = Math.min(expires, room.expires * 1000)
            if (filter.value !== 'all' && room.track !== filter.value) continue
            if (available.checked && room.slots.length >= room.limit) continue
            const current = room.id === client.room?.id
            const ping = current ? client.networkStats()?.rttMs : undefined
            const row = roomRow(room, current, ping, () => {
                void enter(room.track, async signal => {
                    const { joinRoom } = await import('../multiplayer/roomSession')
                    signal.throwIfAborted()
                    return joinRoom(room, signal)
                })
            })
            list.append(row)
        }
        if (!list.children.length) {
            const empty = document.createElement('li')
            empty.textContent = entries.length ? 'Нет комнат с этими условиями.' : 'Нет открытых комнат. Создайте свою или обновите список.'
            list.append(empty)
        }
        if (entries.length) expiry = window.setTimeout(showRooms, expires - now)
    }

    function begin(message: string) {
        const controller = new AbortController()
        attempt = controller
        controls.disabled = true
        status.textContent = message
        back.textContent = 'Отмена'
        return controller.signal
    }

    function finish(message = '') {
        attempt = undefined
        controls.disabled = false
        back.textContent = 'Назад'
        status.textContent = message
    }

    async function search() {
        if (!import.meta.env.DEV || attempt) return
        const signal = begin('Ищем комнаты…')
        try {
            const { listRooms } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            const rooms = await listRooms()
            if (signal.aborted) return
            entries = rooms
            refresh.textContent = 'Обновить'
            showRooms()
            finish()
        } catch {
            if (signal.aborted) return
            entries = undefined
            showRooms()
            finish('Не удалось получить список комнат. Повторите поиск.')
        }
    }

    async function enter(track: PairTrack, admit: Admission) {
        if (!import.meta.env.DEV || attempt || !session.canLaunch) return
        const signal = begin('Готовим трассу…')
        try {
            await launch(track, async () => {
                signal.throwIfAborted()
                status.textContent = 'Подключаемся к комнате…'
                const room = await admit(signal)
                if (signal.aborted) {
                    await room.close()
                    signal.throwIfAborted()
                }
                return room
            })
            if (signal.aborted) return
            finish()
            if (session.pending) menu.close()
        } catch (error) {
            if (signal.aborted) return
            finish(error instanceof Error ? error.message : 'Не удалось подключиться. Обновите список комнат.')
            status.scrollIntoView({ block: 'nearest' })
        }
    }

    function cancel() {
        attempt?.abort()
        finish()
        clearTimeout(expiry)
        menu.close()
    }

    open.onclick = () => {
        if (!canStartRooms() || !session.canLaunch || menu.open) return
        withNickname(() => {
            if (!session.canLaunch) return
            menu.showModal()
            menu.scrollTop = 0
            showRooms()
        })
    }
    menu.oncancel = event => {
        event.preventDefault()
        cancel()
    }
    back.onclick = cancel
    refresh.onclick = search
    filter.onchange = available.onchange = showRooms
    name.oninput = () => name.setCustomValidity('')
    form.onsubmit = event => {
        event.preventDefault()
        const title = name.value.trim()
        if (!title || /[\u0000-\u001f\u007f]/.test(title)) {
            name.setCustomValidity('Введите название без управляющих символов.')
            name.reportValidity()
            return
        }
        const track = route.value
        const limit = Number(capacity.value)
        void enter(track, async signal => {
            const { createRoom } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            return createRoom({ name: title, track, limit }, signal)
        })
    }

    function enable() {
        open.hidden = !canStartRooms()
    }

    return { enable }
}
