import { canStartRooms } from '../multiplayer/availability'
import { maxRoomSize } from '../multiplayer/groupTypes'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { addTrackOptions, createRouteMap, locationName, trackPosition, venueName } from '../ui/tracks/trackMenu'
import type { RoomListing, RoomSession } from '../multiplayer/roomSession'
import type { PairTrack } from '../multiplayer/types'
import type { Session } from './session'
import type { SimulationClient } from './simulationClient'
import { recordGameEvent } from './analytics'

type Admission = (signal: AbortSignal, pitCount?: number) => Promise<RoomSession>

function roomRow(room: RoomListing,
    current: boolean,
    ping: number | null | undefined,
    join: () => void) {

    const row = document.createElement('li')
    const summary = document.createElement('div')
    const name = document.createElement('b')
    name.textContent = room.name
    const position = trackPosition(room.track)
    const seats = room.slots.length + '/' + room.limit
    const drivers = room.slots.map(slot => '№' + (slot + 1) + (slot === room.host ? ' (хост)' : ''))
    const latency = ping == null ? '' : ' · ' + Math.round(ping) + ' мс'
    summary.append(name, locationName(position) + ' · ' + seats + latency, document.createElement('br'), drivers.join(', '))

    const full = room.slots.length >= room.limit
    const button = document.createElement('button')
    button.disabled = current || full
    button.textContent = current ? 'Вы здесь' : full ? 'Нет мест' : 'Войти'
    button.onclick = join
    row.append(createRouteMap(position), summary, button)
    return row
}

export function setupRoomMenu(client: SimulationClient,
    session: Session,
    launch: (track: PairTrack, enter: (pitCount?: number) => Promise<RoomSession>) => Promise<void>) {
    setupDriverButton('rooms-driver')
    const open = document.querySelector<HTMLButtonElement>('#rooms-open')!
    const menu = document.querySelector<HTMLDialogElement>('#rooms-menu')!
    document.getElementById('rooms-capacity')!.textContent = 'до ' + maxRoomSize + ' игроков'
    const back = document.querySelector<HTMLButtonElement>('#rooms-back')!
    const controls = menu.querySelector('fieldset')!
    const status = document.getElementById('rooms-status')!
    const searching = document.getElementById('rooms-searching')!
    const loading = document.querySelector<HTMLDialogElement>('#room-loading')!
    const stage = loading.querySelector('h2')!
    const details = loading.querySelector('p')!
    const refresh = document.querySelector<HTMLButtonElement>('#rooms-refresh')!
    const filter = document.querySelector<HTMLSelectElement>('#rooms-filter')!
    const available = document.querySelector<HTMLInputElement>('#rooms-available')!
    const list = document.getElementById('room-list')!
    const creation = document.querySelector<HTMLDialogElement>('#room-creation')!
    const form = document.querySelector<HTMLFormElement>('#room-form')!
    const name = document.querySelector<HTMLInputElement>('#room-name')!
    const route = document.querySelector<HTMLSelectElement>('#room-track')!

    addTrackOptions(filter)
    addTrackOptions(route, 'kazan')

    let entries: RoomListing[] | undefined
    let expiry: number | undefined
    let attempt: { action: 'search' | 'enter', controller: AbortController } | undefined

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
                void enter(room.track, room.name, 'join', async (signal, pitCount) => {
                    const { joinRoom } = await import('../multiplayer/roomSession')
                    signal.throwIfAborted()
                    return joinRoom(room, signal, pitCount)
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

    function begin(action: 'search' | 'enter') {
        attempt?.controller.abort()
        const controller = new AbortController()
        attempt = { action, controller }
        controls.disabled = action === 'enter'
        refresh.disabled = action === 'search'
        searching.hidden = action !== 'search'
        status.textContent = action === 'search' ? '' : 'Готовим трассу…'
        back.textContent = action === 'search' ? 'Назад' : 'Отмена'
        return controller.signal
    }

    function finish(message = '') {
        attempt = undefined
        searching.hidden = true
        loading.close()
        controls.disabled = false
        refresh.disabled = false
        back.textContent = 'Назад'
        status.textContent = message
        if (message) status.scrollIntoView({ block: 'nearest' })
    }

    async function search() {
        if (!import.meta.env.DEV || attempt) return
        const signal = begin('search')
        const start = performance.now()
        let result = 'error'
        entries = undefined
        showRooms()
        try {
            const { listRooms } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            const rooms = await listRooms()
            if (signal.aborted) return
            entries = rooms
            showRooms()
            result = 'ok'
            finish()
        } catch {
            if (signal.aborted) return
            finish('Не удалось получить список комнат. Нажмите «Обновить», чтобы повторить поиск.')
        } finally {
            const found = !signal.aborted && result === 'ok' ? entries : undefined
            recordGameEvent('room_search', {
                result: signal.aborted ? 'cancelled' : result, ms: Math.round(performance.now() - start),
                rooms: found?.length ?? 0, available: found?.filter(room => room.slots.length < room.limit).length ?? 0
            })
        }
    }

    async function enter(track: PairTrack,
        title: string,
        action: 'create' | 'join',
        admit: Admission) {

        if (!import.meta.env.DEV || attempt?.action === 'enter' || !session.canLaunch) return
        creation.close()
        const signal = begin('enter')
        const start = performance.now()
        let phase = 'track'
        let result = 'error'
        try {
            await launch(track, async pitCount => {
                signal.throwIfAborted()
                phase = 'connection'
                status.textContent = ''
                stage.textContent = action === 'create' ? 'Создаём комнату…' : 'Подключаемся к комнате…'
                details.textContent = title + ' · ' + locationName(trackPosition(track))
                loading.showModal()
                const room = await admit(signal, pitCount)
                if (signal.aborted) {
                    await room.close()
                    signal.throwIfAborted()
                }
                return room
            })
            if (signal.aborted) return
            result = session.pending ? 'admitted' : 'not_started'
            finish()
            if (session.pending) menu.close()
        } catch (error) {
            if (signal.aborted) return
            finish(error instanceof Error ? error.message : 'Не удалось подключиться. Обновите список комнат.')
        } finally {
            recordGameEvent('room_entry', {
                action, track, stage: phase, result: signal.aborted ? 'cancelled' : result,
                ms: Math.round(performance.now() - start)
            })
        }
    }

    function cancel() {
        attempt?.controller.abort()
        finish()
        clearTimeout(expiry)
        menu.close()
    }

    function cancelAdmission() {
        attempt?.controller.abort()
        finish()
        if (!entries) void search()
    }

    function suggestRoomName() {
        const number = Math.floor(100 + Math.random() * 900)
        name.placeholder = venueName(trackPosition(route.value)) + ' ' + number
    }

    open.onclick = () => {
        if (!canStartRooms() || !session.canLaunch || menu.open) return
        withNickname(() => {
            if (!session.canLaunch || menu.open) return
            menu.showModal()
            menu.scrollTop = 0
            void search()
        })
    }
    menu.oncancel = event => {
        event.preventDefault()
        cancel()
    }
    loading.oncancel = event => {
        event.preventDefault()
        cancelAdmission()
    }
    back.onclick = cancel
    document.getElementById('room-cancel')!.onclick = cancelAdmission
    refresh.onclick = search
    filter.onchange = available.onchange = showRooms
    route.onchange = suggestRoomName
    document.getElementById('room-new')!.onclick = () => {
        name.value = ''
        suggestRoomName()
        name.setCustomValidity('')
        creation.showModal()
    }
    document.getElementById('room-dismiss')!.onclick = () => creation.close()
    name.oninput = () => name.setCustomValidity('')
    form.onsubmit = event => {
        event.preventDefault()
        const title = name.value.trim() || name.placeholder
        if (/[\u0000-\u001f\u007f]/.test(title)) {
            name.setCustomValidity('Введите название без управляющих символов.')
            name.reportValidity()
            return
        }
        const track = route.value
        void enter(track, title, 'create', async (signal, pitCount) => {
            const { createRoom } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            return createRoom({ name: title, track, limit: maxRoomSize }, signal, pitCount)
        })
    }

    function enable() {
        open.hidden = !canStartRooms()
    }

    return { enable }
}
