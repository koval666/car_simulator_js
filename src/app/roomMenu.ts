import { canStartRooms, networkTrack } from '../multiplayer/availability'
import { botTracks, loadBotLine } from '../multiplayer/botLine'
import { maxRoomSize } from '../multiplayer/groupTypes'
import { botDrivers } from '../profile'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { addTrackOptions, createRouteMap, locationName, trackPosition, venueName } from '../ui/tracks/trackMenu'
import type { RoomListing, RoomSession, RoomSettings } from '../multiplayer/roomSession'
import type { PairTrack } from '../multiplayer/types'
import type { Session } from './session'
import type { SimulationClient } from './simulationClient'
import { recordGameEvent } from './analytics'

type Admission = (signal: AbortSignal, pitCount?: number) => Promise<RoomSession>
type PreparedRoom = { room: RoomSession, botLine?: Float32Array }

const rotationMs = 5 * 60 * 1000

function roomName(track: PairTrack, number: number) {
    return venueName(trackPosition(track)) + ' ' + number
}

function rotationSeed(interval: number) {
    const seed = Math.imul(interval ^ interval >>> 16, 0x45d9f3b)
    return (seed ^ seed >>> 16) >>> 0
}

function rotationIndex(interval: number, count: number) {
    return rotationSeed(interval) % count
}

function featuredBots(interval: number) {
    const available = botDrivers.map((_, index) => index)
    let seed = rotationSeed(rotationSeed(interval))
    function draw(size: number) {
        const index = seed % size
        seed = Math.floor(seed / size)
        return index
    }

    const count = 1 + draw(available.length)
    const roster: number[] = []
    while (roster.length < count) {
        roster.push(available.splice(draw(available.length), 1)[0])
    }
    return roster
}

function featuredRoom(now: number): RoomSettings | undefined {
    const tracks = botTracks.filter(slug => networkTrack(slug))
    if (!tracks.length) return
    const interval = Math.floor(now / rotationMs)
    const count = tracks.length
    let index = count <= 2 ? interval % count : rotationIndex(interval, count)
    if (count > 2 && interval % 2) {
        // Корректируем только нечётные интервалы, чтобы исключить повторы с обеих сторон без истории на клиенте.
        const before = rotationIndex(interval - 1, count)
        const after = rotationIndex(interval + 1, count)
        while (index === before || index === after) index = (index + 1) % count
    }
    const track = tracks[index]
    return { name: roomName(track, 100 + rotationIndex(interval, 900)), track, limit: maxRoomSize, botRoster: featuredBots(interval) }
}

function watchOnline(open: HTMLButtonElement,
    menu: HTMLDialogElement,
    read: () => Promise<RoomListing[]>) {
    const label = document.getElementById('rooms-online')!
    let visible = false
    let timer: number | undefined
    let revision = 0

    async function refresh() {
        clearTimeout(timer)
        const request = ++revision
        if (!visible || document.hidden || menu.open) {
            label.hidden = true
            return
        }
        let count = 0
        const now = Date.now()
        let next = now + 15000
        try {
            const rooms = await read()
            for (const room of rooms) {
                if (room.expires * 1000 <= Date.now()) continue
                count += room.slots.length
                next = Math.min(next, room.expires * 1000)
            }
        } catch {
            count = 0
        }
        if (request !== revision) return
        label.hidden = !count
        label.textContent = count ? 'Онлайн: ' + count : ''
        timer = window.setTimeout(refresh, Math.max(1000, next - Date.now()))
    }

    new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting
        void refresh()
    }).observe(open)
    document.addEventListener('visibilitychange', refresh)
    menu.addEventListener('toggle', refresh)
}

function roomRow(room: RoomListing | RoomSettings,
    join: () => void,
    current = false,
    ping?: number | null) {

    const row = document.createElement('li')
    const summary = document.createElement('div')
    const name = document.createElement('b')
    name.textContent = room.name
    const position = trackPosition(room.track)
    const players = 'slots' in room ? room.slots.length : 0
    const bots = 'slots' in room ? room.botCount : room.botRoster?.length ?? 0
    const latency = ping == null ? '' : ': ' + Math.round(ping) + ' мс'
    summary.append(name, locationName(position) + ': ' + (players + bots) + '/' + room.limit + latency)

    const full = players >= room.limit
    const button = document.createElement('button')
    button.disabled = current || full
    button.textContent = current ? 'Вы здесь' : full ? 'Нет мест' : 'Войти'
    button.onclick = join
    row.append(createRouteMap(position), summary, button)
    return row
}

export function setupRoomMenu(client: SimulationClient,
    session: Session,
    launch: (track: PairTrack, enter: (pitCount?: number) => Promise<PreparedRoom>) => Promise<void>) {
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

    let entries: RoomListing[] = []
    let confirmed = false
    let pending: Promise<RoomListing[]> | undefined
    let expiry: number | undefined
    let attempt: { action: 'search' | 'enter', controller: AbortController } | undefined

    function readRooms() {
        pending ??= import('../multiplayer/roomSession').then(module => module.listRooms())
            .finally(() => { pending = undefined })
        return pending
    }

    if (canStartRooms()) watchOnline(open, menu, async () => {
        const rooms = await readRooms()
        if (!menu.open && !session.inRoom) entries = rooms
        return rooms
    })

    function showRooms() {
        clearTimeout(expiry)
        list.replaceChildren()
        if (!menu.open) return
        const now = Date.now()
        entries = entries.filter(room => room.expires * 1000 > now)
        let expires = Infinity
        for (const room of entries) {
            expires = Math.min(expires, room.expires * 1000)
            if (filter.value !== 'all' && room.track !== filter.value) continue
            if (available.checked && room.slots.length >= room.limit) continue
            const current = room.id === client.room?.id
            const ping = current ? client.networkStats()?.rttMs : undefined
            const row = roomRow(room, () => {
                void enter(room, 'join', async (signal, pitCount) => {
                    const { joinRoom } = await import('../multiplayer/roomSession')
                    signal.throwIfAborted()
                    return joinRoom(room, signal, pitCount)
                })
            }, current, ping)
            list.append(row)
        }
        const offer = confirmed && !entries.length && featuredRoom(now)
        if (offer) {
            expires = now + rotationMs - now % rotationMs
            if (filter.value === 'all' || filter.value === offer.track) {
                list.append(roomRow(offer, () => create(offer)))
            }
        }
        searching.hidden = attempt?.action !== 'search' || list.children.length > 0
        if (confirmed && !list.children.length) {
            const empty = document.createElement('li')
            empty.textContent = entries.length || offer ? 'Нет комнат с этими условиями.' : 'Нет открытых комнат. Создайте свою или обновите список.'
            list.append(empty)
        }
        if (Number.isFinite(expires)) expiry = window.setTimeout(() => {
            if (!menu.open) return
            if (attempt) showRooms()
            else void search()
        }, expires - now)
    }

    function begin(action: 'search' | 'enter') {
        attempt?.controller.abort()
        const controller = new AbortController()
        attempt = { action, controller }
        controls.disabled = action === 'enter'
        refresh.disabled = action === 'search'
        searching.hidden = true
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
        if (!canStartRooms() || attempt) return
        const signal = begin('search')
        const start = performance.now()
        let result = 'error'
        confirmed = false
        showRooms()
        const preview = list.children.length
        try {
            const rooms = await readRooms()
            if (signal.aborted) return
            entries = rooms
            confirmed = true
            result = 'ok'
            finish()
            showRooms()
        } catch {
            if (signal.aborted) return
            finish('Не удалось обновить список комнат. Нажмите «Обновить», чтобы повторить поиск.')
        } finally {
            const found = !signal.aborted && result === 'ok' ? entries : undefined
            recordGameEvent('room_search', {
                result: signal.aborted ? 'cancelled' : result, ms: Math.round(performance.now() - start),
                preview, rooms: found?.length ?? 0, available: found?.filter(room => room.slots.length < room.limit).length ?? 0
            })
        }
    }

    function create(settings: RoomSettings) {
        void enter(settings, 'create', async (signal, pitCount) => {
            const { createRoom, listRooms } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            if (settings.botRoster) {
                const rooms = await listRooms().catch(() => {
                    throw new Error('Не удалось проверить список комнат. Обновите его и попробуйте ещё раз.')
                })
                signal.throwIfAborted()
                entries = rooms
                confirmed = true
                showRooms()
                if (rooms.length || featuredRoom(Date.now())?.track !== settings.track) {
                    throw new Error('Список комнат изменился. Выберите заезд.')
                }
            }
            return createRoom(settings, signal, pitCount)
        })
    }

    async function enter(settings: RoomSettings,
        action: 'create' | 'join',
        admit: Admission) {

        if (!canStartRooms() || attempt?.action === 'enter' || !session.canLaunch) return
        const { track, name } = settings
        creation.close()
        const signal = begin('enter')
        const start = performance.now()
        let phase = 'track'
        let result = 'error'
        try {
            await launch(track, async pitCount => {
                signal.throwIfAborted()
                const botLine = settings.botRoster ? await loadBotLine(track) : undefined
                signal.throwIfAborted()
                phase = 'connection'
                status.textContent = ''
                stage.textContent = action === 'create' ? 'Создаём комнату…' : 'Подключаемся к комнате…'
                details.textContent = name + ': ' + locationName(trackPosition(track))
                loading.showModal()
                const room = await admit(signal, pitCount)
                if (signal.aborted) {
                    await room.close()
                    signal.throwIfAborted()
                }
                return { room, botLine }
            })
            if (signal.aborted) return
            result = session.pending ? 'admitted' : 'not_started'
            finish()
            if (session.pending) {
                entries = []
                clearTimeout(expiry)
                menu.close()
            }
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
        if (!confirmed) void search()
    }

    function suggestRoomName() {
        const number = Math.floor(100 + Math.random() * 900)
        name.placeholder = roomName(route.value, number)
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
        create({ name: title, track: route.value, limit: maxRoomSize })
    }

    function enable() {
        open.hidden = !canStartRooms()
    }

    return { enable }
}
