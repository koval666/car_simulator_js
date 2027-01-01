import { canStartRooms, catalogTrack, networkTrack, roomCapacity } from '../multiplayer/availability'
import { botTracks, botVehiclesForTrack, loadBotLine } from '../multiplayer/botLine'
import { maxRoomSize } from '../multiplayer/groupTypes'
import { botDrivers } from '../profile'
import { readObject, trySaveJson } from '../storage/preferences'
import { setupDriverButton, withNickname } from '../ui/driverDialog'
import { addTrackFilterOptions, addTrackOptions, createRouteMap, locationName, trackPosition, venueName } from '../ui/tracks/trackMenu'
import { selectedVehicle, vehicles, vehicleTitle } from '../vehicle/catalog'
import { allowsVehicle } from '../world/tracks/access'
import type { RoomListing, RoomSession, RoomSettings } from '../multiplayer/roomSession'
import type { PairTrack } from '../multiplayer/types'
import type { Session } from './session'
import type { SimulationClient } from './simulationClient'
import { recordGameEvent } from './analytics'

type Admission = (signal: AbortSignal, pitCount: number | undefined, attempts: Record<string, number>) => Promise<RoomSession>
type PreparedRoom = { room: RoomSession, botLine?: Float32Array }

const rotationMs = 5 * 60 * 1000
const roomFiltersKey = 'yaGonka.roomFilters'

function roomName(track: PairTrack, number: number) {
    return venueName(trackPosition(track)) + ' ' + number
}

function rotationSeed(interval: number) {
    const seed = Math.imul(interval ^ interval >>> 16, 0x45d9f3b)
    return (seed ^ seed >>> 16) >>> 0
}

function rotatingChoice<T>(interval: number,
    choices: readonly T[],
    seed = rotationSeed): T | undefined {

    const count = choices.length
    if (!count) return
    if (count <= 2) return choices[interval % count]

    if (interval % 2 === 0) return choices[seed(interval) % count]

    // Соседние чётные интервалы известны без истории на клиенте.
    const before = seed(interval - 1) % count
    const after = seed(interval + 1) % count
    const remaining = choices.filter((_, index) => index !== before && index !== after)
    return remaining[seed(interval) % remaining.length]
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
    const interval = Math.floor(now / rotationMs)
    const track = rotatingChoice(interval, botTracks.filter(catalogTrack))
    if (!track) return
    const vehicle = rotatingChoice(interval, botVehiclesForTrack(track), step => rotationSeed(rotationSeed(step) >>> 8))
    if (!vehicle) return

    return {
        name: roomName(track, 100 + rotationSeed(interval) % 900), track, limit: roomCapacity(track),
        vehicleId: vehicle.id, botRoster: featuredBots(interval)
    }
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
    summary.append(name, details)
    row.append(createRouteMap(position), summary, button)

    function update(room: RoomListing | RoomSettings,
        join: () => void,
        current: boolean,
        ping?: number | null) {

        const profile = vehicles.find(item => item.id === room.vehicleId)
        const allowed = !!profile && allowsVehicle(track, profile.id)
        row.inert = !allowed
        const model = profile ? vehicleTitle(profile) : 'Машина недоступна'
        const players = 'slots' in room ? room.slots.length : 0
        const bots = 'slots' in room ? room.botCount : room.botRoster?.length ?? 0
        const latency = ping == null ? '' : ': ' + Math.round(ping) + ' мс'
        const text = locationName(position) + ': ' + (players + bots) + '/' + room.limit + latency + ' · ' + model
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
    requestRoomVehicle: (room: RoomSettings) => Promise<boolean>,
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
    const savedFilters = readObject(roomFiltersKey)
    filter.value = Array.from(filter.options).find(option => option.value === savedFilters.track)?.value ?? 'all'
    available.checked = savedFilters.hideFull === true

    addTrackOptions(route)

    let entries: RoomListing[] = []
    let confirmed = false
    const online = document.getElementById('rooms-online')!
    let visible = false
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
        return canStartRooms() && !document.hidden && !creation.open && !session.inRoom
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
        if (!menu.open || document.hidden) return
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
                void enter(room, 'join', async (signal, pitCount, attempts) => {
                    const { joinRoom } = await import('../multiplayer/roomSession')
                    signal.throwIfAborted()
                    return joinRoom(room, signal, pitCount, attempts)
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
                const current = featuredRoom(Date.now())
                if (rooms.length || current?.track !== settings.track || current.vehicleId !== settings.vehicleId) {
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
        action: 'create' | 'join',
        admit: Admission) {

        if (!canStartRooms() || attempt?.action === 'enter' || !session.canLaunch) return
        const { track, name } = settings
        pausePolling()
        creation.close()
        const signal = begin('enter')
        const attempts = {}
        const start = performance.now()
        let phase = 'vehicle'
        let result = 'error'
        try {
            if (!await requestRoomVehicle(settings)) {
                result = 'cancelled'
                finish()
                return
            }
            signal.throwIfAborted()
            phase = 'track'
            await launch(track, async pitCount => {
                signal.throwIfAborted()
                const botLine = settings.botRoster ? await loadBotLine(track) : undefined
                signal.throwIfAborted()
                phase = 'connection'
                status.textContent = ''
                showAttempt(action, name, track)
                loading.showModal()
                const room = await admit(signal, pitCount, attempts)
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
            finish(message)
        } finally {
            if (!signal.aborted && menu.open) {
                showRooms()
                schedule(Date.now() + refreshMs)
            }
            recordGameEvent('room_entry', {
                action, track, stage: phase, result: signal.aborted ? 'cancelled' : result,
                ...attempts,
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
        document.getElementById('room-vehicle')!.textContent = 'Все участники на ' + vehicleTitle(selectedVehicle)
        const limit = roomCapacity(route.value)
        submit.textContent = limit === maxRoomSize ? 'Создать и выехать' : `Создать · до ${limit} игроков`
    }

    function openCatalog() {
        menu.showModal()
        menu.scrollTop = 0
        online.hidden = true
    }

    function showAttempt(action: 'create' | 'join', name: string, track: PairTrack) {
        const location = locationName(trackPosition(track))
        stage.textContent = action === 'create' ? 'Создаём комнату…' : 'Подключаемся к комнате…'
        details.textContent = name + ': ' + location
    }

    if (canStartRooms()) {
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
    filter.onchange = available.onchange = () => {
        trySaveJson(roomFiltersKey, { track: filter.value, hideFull: available.checked })
        showRooms()
    }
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
        create({ name: title, vehicleId: selectedVehicle.id, track: route.value, limit: roomCapacity(route.value) })
    }

    function enable() {
        open.hidden = !canStartRooms()
    }

    function refreshVehicle() {
        addTrackOptions(route, networkTrack(route.value) ? route.value : 'kazan')
        resumeCatalog()
    }

    return { enable, refreshVehicle }
}
