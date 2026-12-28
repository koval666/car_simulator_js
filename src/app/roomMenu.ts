import { canStartRooms, networkTrack, roomCapacity } from '../multiplayer/availability'
import { botTracks, loadBotLine } from '../multiplayer/botLine'
import { maxRoomSize } from '../multiplayer/groupTypes'
import { botDrivers } from '../profile'
import { driverProfile } from '../storage/driver'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { addTrackFilterOptions, addTrackOptions, createRouteMap, locationName, trackPosition, venueName } from '../ui/tracks/trackMenu'
import { selectedVehicle, vehicles, vehicleTitle } from '../vehicle/catalog'
import { allowsVehicle } from '../world/tracks/access'
import type { RoomListing, RoomSession, RoomSettings } from '../multiplayer/roomSession'
import type { PairTrack } from '../multiplayer/types'
import type { Session } from './session'
import type { SimulationClient } from './simulationClient'
import { recordGameEvent } from './analytics'
import { subscribeVehicleActivity } from './vehicleMenu'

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
    return { name: roomName(track, 100 + rotationIndex(interval, 900)), track, limit: roomCapacity(track), botRoster: featuredBots(interval) }
}

const refreshMs = 15_000
const searchError = 'Не удалось обновить список комнат. Нажмите «Обновить», чтобы повторить поиск.'

function roomRow(track: PairTrack) {
    const row = document.createElement('li')
    const summary = document.createElement('div')
    const name = document.createElement('b')
    const details = document.createTextNode('')
    const button = document.createElement('button')
    const position = trackPosition(track)
    const allowed = allowsVehicle(track, selectedVehicle.id)
    row.inert = !allowed
    const restriction = allowed ? '' : ' · Только ' + vehicles.filter(vehicle => allowsVehicle(track, vehicle.id))
        .map(vehicle => vehicle.id === 'ad_sodi_rt10' ? 'Sodi RT10' : vehicleTitle(vehicle)).join(', ')
    summary.append(name, details)
    row.append(createRouteMap(position), summary, button)

    function update(room: RoomListing | RoomSettings,
        join: () => void,
        current: boolean,
        ping?: number | null) {

        const players = 'slots' in room ? room.slots.length : 0
        const bots = 'slots' in room ? room.botCount : room.botRoster?.length ?? 0
        const latency = ping == null ? '' : ': ' + Math.round(ping) + ' мс'
        const text = locationName(position) + ': ' + (players + bots) + '/' + room.limit + latency + restriction
        const full = players >= room.limit
        const disabled = current || full || !allowed
        const action = current ? 'Вы здесь' : full ? 'Нет мест' : 'Войти'
        if (name.textContent !== room.name) name.textContent = room.name
        if (details.data !== text) details.data = text
        if (button.disabled !== disabled) button.disabled = disabled
        if (button.textContent !== action) button.textContent = action
        button.onclick = disabled ? null : join
    }

    return { row, update }
}

export function setupRoomMenu(client: SimulationClient,
    session: Session,
    launch: (track: PairTrack, enter: (pitCount?: number) => Promise<PreparedRoom>) => Promise<void>) {
    setupDriverButton('rooms-driver')
    const open = document.querySelector<HTMLButtonElement>('#rooms-open')!
    const menu = document.querySelector<HTMLDialogElement>('#rooms-menu')!
    const capacity = document.getElementById('rooms-capacity')!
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
    const submit = document.getElementById('room-create')!
    const name = document.querySelector<HTMLInputElement>('#room-name')!
    const route = document.querySelector<HTMLSelectElement>('#room-track')!

    addTrackFilterOptions(filter)
    addTrackOptions(route, 'kazan')

    let entries: RoomListing[] = []
    let confirmed = false
    const online = document.getElementById('rooms-online')!
    let visible = false
    let active = false
    let timer: number | undefined
    let expiry: number | undefined
    let revision = 0
    let pending: { promise: Promise<RoomListing[]>, started: number, stale: boolean } | undefined
    let attempt: { action: 'search' | 'enter', controller: AbortController } | undefined

    function readRooms() {
        if (!pending) {
            const promise = import('../multiplayer/roomSession').then(module => module.listRooms())
                .finally(() => { pending = undefined })
            pending = { promise, started: Date.now(), stale: false }
        }
        return pending
    }

    function pausePolling() {
        clearTimeout(timer)
        clearTimeout(expiry)
        revision++
        if (pending) pending.stale = true
        if (attempt?.action === 'search') {
            attempt.controller.abort()
            finish()
        }
    }

    function canPoll() {
        return active && canStartRooms() && !document.hidden && !creation.open && !session.inRoom
            && !attempt && (menu.open || visible && !session.pending)
    }

    function schedule(next: number) {
        clearTimeout(timer)
        if (canPoll()) timer = window.setTimeout(() => updateCatalog(), Math.max(0, next - Date.now()))
    }

    function resumeCatalog() {
        if (!canPoll()) return
        if (menu.open) showRooms()
        void updateCatalog(menu.open && !confirmed)
    }

    let rows = new Map<string, ReturnType<typeof roomRow>>()
    const empty = document.createElement('li')

    function showRooms() {
        clearTimeout(expiry)
        if (!active || !menu.open || document.hidden) return
        const limit = filter.value === 'all' ? maxRoomSize : roomCapacity(filter.value)
        capacity.textContent = 'до ' + limit + ' игроков'
        const now = Date.now()
        entries = entries.filter(room => room.expires * 1000 > now)
        const offer = confirmed && !entries.length && featuredRoom(now)
        let expires = offer ? now + rotationMs - now % rotationMs : Infinity
        const next = new Map<string, ReturnType<typeof roomRow>>()
        const top = list.scrollTop
        const menuTop = menu.scrollTop

        function display(room: RoomListing | RoomSettings, join: () => void) {
            if (filter.value !== 'all' && room.track !== filter.value) return
            if ('slots' in room && available.checked && room.slots.length >= room.limit) return
            const key = 'slots' in room ? room.id : 'offer:' + room.track
            const item = rows.get(key) ?? roomRow(room.track)
            const current = 'slots' in room && room.id === client.room?.id
            item.update(room, join, current, current ? client.networkStats()?.rttMs : undefined)
            next.set(key, item)
        }

        for (const room of entries) {
            expires = Math.min(expires, room.expires * 1000)
            display(room, () => {
                void enter(room, 'join', async (signal, pitCount) => {
                    const { joinRoom } = await import('../multiplayer/roomSession')
                    signal.throwIfAborted()
                    return joinRoom(room, signal, pitCount)
                })
            })
        }
        if (offer) display(offer, () => create(offer))
        for (const [key, item] of rows) {
            if (!next.has(key)) item.row.remove()
        }
        rows = next
        searching.hidden = attempt?.action !== 'search' || rows.size > 0
        if (confirmed && !rows.size) {
            empty.textContent = entries.length || offer ? 'Нет комнат с этими условиями.' : 'Нет открытых комнат. Создайте свою или обновите список.'
            if (!empty.parentNode) list.append(empty)
        } else {
            empty.remove()
        }
        for (const { row } of rows.values()) {
            if (!row.parentNode) list.append(row)
        }
        if (list.scrollTop !== top) list.scrollTop = top
        if (menu.scrollTop !== menuTop) menu.scrollTop = menuTop
        if (Number.isFinite(expires) && !creation.open && attempt?.action !== 'enter') {
            expiry = window.setTimeout(showRooms, expires - now)
        }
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

    async function updateCatalog(foreground = false) {
        if (!canPoll()) return
        clearTimeout(timer)
        const request = ++revision
        const signal = foreground ? begin('search') : undefined
        const start = performance.now()
        if (foreground) showRooms()
        const preview = list.children.length
        let result = 'error'
        let next = Date.now() + refreshMs
        try {
            if (pending?.stale) await pending.promise.catch(() => undefined)
            if (request !== revision) return
            const read = readRooms()
            next = read.started + refreshMs
            const rooms = await read.promise
            if (request !== revision) return
            const now = Date.now()
            entries = rooms.filter(room => room.expires * 1000 > now)
            result = 'ok'
            if (menu.open) {
                confirmed = true
                if (foreground) finish()
                else if (status.textContent === searchError) status.textContent = ''
                showRooms()
            } else {
                let count = 0
                for (const room of entries) {
                    count += room.slots.length
                    next = Math.min(next, room.expires * 1000)
                }
                online.hidden = !count
                online.textContent = count ? 'Онлайн: ' + count : ''
            }
        } catch {
            if (request !== revision) return
            if (foreground) finish(searchError)
            if (!menu.open) online.hidden = true
        } finally {
            if (request === revision) schedule(next)
            if (signal) {
                const found = !signal.aborted && result === 'ok' ? entries : undefined
                recordGameEvent('room_search', {
                    result: signal.aborted ? 'cancelled' : result, ms: Math.round(performance.now() - start),
                    preview, rooms: found?.length ?? 0, available: found?.filter(room => room.slots.length < room.limit).length ?? 0
                })
            }
        }
    }

    function create(settings: RoomSettings) {
        void enter(settings, 'create', async (signal, pitCount) => {
            const { createRoom } = await import('../multiplayer/roomSession')
            signal.throwIfAborted()
            if (settings.botRoster) {
                if (pending) await pending.promise.catch(() => undefined)
                signal.throwIfAborted()
                const rooms = await readRooms().promise.catch(() => {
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

    function enter(settings: RoomSettings, action: 'create' | 'join', admit: Admission) {
        withNickname(() => void startAdmission(settings, action, admit))
    }

    async function startAdmission(settings: RoomSettings,
        action: 'create' | 'join' | 'promo',
        admit: Admission) {

        if (!canStartRooms() || attempt?.action === 'enter' || !session.canLaunch) return
        const { track, name } = settings
        pausePolling()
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
                showAttempt(action, name, track)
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
                confirmed = false
                menu.close()
            }
        } catch (error) {
            if (signal.aborted) return
            const message = error instanceof Error ? error.message : 'Не удалось подключиться. Обновите список комнат.'
            finish(action === 'promo' && phase === 'connection'
                ? 'Не удалось войти в комнату. Проверьте подключение и нажмите «Обновить» или вернитесь назад.'
                : message)
        } finally {
            if (!signal.aborted && menu.open) {
                showRooms()
                schedule(Date.now() + refreshMs)
            }
            recordGameEvent('room_entry', {
                action, track, stage: phase, result: signal.aborted ? 'cancelled' : result,
                ms: Math.round(performance.now() - start)
            })
        }
    }

    function cancel() {
        pausePolling()
        attempt?.controller.abort()
        finish()
        menu.close()
    }

    function cancelAdmission() {
        pausePolling()
        attempt?.controller.abort()
        finish()
        resumeCatalog()
    }

    function updateRoomDefaults() {
        const number = Math.floor(100 + Math.random() * 900)
        name.placeholder = roomName(route.value, number)
        const limit = roomCapacity(route.value)
        submit.textContent = limit === maxRoomSize ? 'Создать и выехать' : `Создать · до ${limit} игроков`
    }

    function openCatalog() {
        menu.showModal()
        menu.scrollTop = 0
        online.hidden = true
    }

    function showAttempt(action: 'create' | 'join' | 'promo', name: string, track: PairTrack) {
        const location = locationName(trackPosition(track))
        if (action === 'promo') {
            stage.textContent = 'Ищем свободную комнату…'
            details.textContent = location
            return
        }

        stage.textContent = action === 'create' ? 'Создаём комнату…' : 'Подключаемся к комнате…'
        details.textContent = name + ': ' + location
    }

    function startPromo(track: PairTrack) {
        if (!active || !canStartRooms() || !session.canLaunch || menu.open || !networkTrack(track)) return
        filter.value = track
        openCatalog()
        const name = roomName(track, Math.floor(100 + Math.random() * 900))
        const settings = { name, track, limit: roomCapacity(track) }
        void startAdmission(settings, 'promo', async (signal, pitCount) => {
            const { findOrCreateRoom } = await import('../multiplayer/roomSession')
            if (pending) await pending.promise.catch(() => undefined)
            signal.throwIfAborted()
            const room = await findOrCreateRoom(settings, signal, pitCount,
                (action, title) => showAttempt(action, title, track))
            if (!driverProfile.nickname && !signal.aborted) {
                const nickname = 'Пилот ' + Math.floor(1000 + Math.random() * 9000)
                room.setDriverProfile({ ...driverProfile, nickname })
            }
            return room
        })
    }

    if (canStartRooms()) {
        subscribeVehicleActivity(value => {
            active = value
            if (active) resumeCatalog()
            else pausePolling()
        })
        new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting
            if (menu.open) return
            if (visible) resumeCatalog()
            else pausePolling()
        }).observe(open)
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) pausePolling()
            else resumeCatalog()
        })
        menu.onclose = () => {
            if (menu.open) return
            pausePolling()
            confirmed = false
            rows.clear()
            list.replaceChildren()
            resumeCatalog()
        }
        creation.onclose = () => {
            if (menu.open) resumeCatalog()
        }
    }

    open.onclick = () => {
        if (!canStartRooms() || !session.canLaunch || menu.open) return
        withNickname(() => {
            if (!session.canLaunch || menu.open) return
            openCatalog()
            void updateCatalog(true)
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
    refresh.onclick = () => updateCatalog(true)
    filter.onchange = available.onchange = showRooms
    route.onchange = updateRoomDefaults
    document.getElementById('room-new')!.onclick = () => {
        pausePolling()
        name.value = ''
        updateRoomDefaults()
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
        create({ name: title, track: route.value, limit: roomCapacity(route.value) })
    }

    function enable() {
        open.hidden = !canStartRooms()
    }

    return { enable, startPromo }
}
