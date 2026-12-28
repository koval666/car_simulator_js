import type { TrackDayEntry, TrackDayView } from '../multiplayer/trackDay'
import { paintHex } from '../profile'
import { vehicles, vehicleTitle } from '../vehicle/catalog'
import { lapTime } from '../timing/lapRecord'

function roomTime(ms: number) {
    const seconds = Math.floor(ms / 1000)
    const minutes = Math.floor(seconds / 60)
    return Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0')
        + ':' + String(seconds % 60).padStart(2, '0')
}

function gapToLeader(best: number | null, leader: number | null) {
    return best === null || leader === null ? '—' : '+' + (best - leader).toFixed(3)
}

function styleDriver(row: HTMLElement, entry: TrackDayEntry) {
    row.classList.toggle('mine', entry.mine)
    row.classList.toggle('left', entry.slot === null)
    row.style.setProperty('--paint', '#' + paintHex(entry.color).toString(16).padStart(6, '0'))
}

function resultRow(entry: TrackDayEntry,
    place: number,
    leader: number | null) {

    const row = document.createElement('tr')
    styleDriver(row, entry)
    row.insertCell().textContent = entry.best === null ? '—' : String(place)
    const driver = row.insertCell()
    const name = document.createElement('bdi')
    name.textContent = entry.nickname
    const mark = document.createElement('small')
    const state = entry.slot === null ? 'Вышел: ' + entry.id.slice(0, 4) : '№' + (entry.slot + 1)
    const vehicle = vehicles.find(profile => profile.id === entry.vehicleId)!
    mark.textContent = (entry.mine ? state + ' · Вы' : state) + ' · ' + vehicleTitle(vehicle)
    driver.append(name, mark)
    row.insertCell().textContent = entry.best === null ? '—' : lapTime(entry.best)
    row.insertCell().textContent = place === 1 ? '—' : gapToLeader(entry.best, leader)
    return row
}

function standingsRow(entry: TrackDayEntry,
    index: number,
    leader: number | null) {

    const row = document.createElement('div')
    styleDriver(row, entry)
    const place = document.createElement('b')
    place.textContent = entry.best === null ? '—' : String(index + 1)
    const driver = document.createElement('bdi')
    if (entry.mine) {
        const nickname = document.createElement('span')
        nickname.dir = 'auto'
        nickname.textContent = entry.nickname
        driver.append('Вы (', nickname, ')')
    } else {
        driver.textContent = entry.nickname
    }
    const time = document.createElement('span')
    time.textContent = index === 0 && leader !== null ? lapTime(leader) : gapToLeader(entry.best, leader)
    row.append(place, driver, time)
    return row
}

function showStandings(board: HTMLElement,
    entries: TrackDayView['entries'],
    capacity: number) {

    if (!capacity || !entries.length) {
        board.replaceChildren()
        return
    }
    const leader = entries[0].best
    const mine = entries.findIndex(entry => entry.mine)
    const count = Math.min(capacity, entries.length)
    const pinned = leader !== null && count > 1 ? 1 : 0
    const neighbors = count - pinned
    const start = Math.max(pinned, Math.min(mine - Math.floor(neighbors / 2), entries.length - neighbors))
    const rows = []
    if (pinned) rows.push(standingsRow(entries[0], 0, leader))
    for (let i = start; i < start + neighbors; i++) rows.push(standingsRow(entries[i], i, leader))
    board.replaceChildren(...rows)
}

function notice(view: TrackDayView) {
    switch (view.status) {
        case 'pending': return 'Круг ' + view.lap + ': Ждём подтверждения'
        case 'confirmed': return 'Круг ' + view.lap + ' зачтён: ' + lapTime(view.lastTime ?? undefined)
        case 'invalid': return view.reason || 'Круг не зачтён'
        case 'disconnected': return 'Нет связи с хостом'
        case 'ready': return ''
    }
}

export function createTrackDayPanel() {
    const button = document.querySelector<HTMLButtonElement>('#open-track-day')!
    const dialog = document.querySelector<HTMLDialogElement>('#track-day')!
    const clock = document.getElementById('room-clock')!
    const results = document.getElementById('room-results')!
    const scroll = document.getElementById('standings-scroll')!
    const board = document.getElementById('room-standings')!
    let capacity = 0
    const best = document.getElementById('room-best')!
    const message = document.getElementById('day-notice')!
    let previous: TrackDayView['entries'] | undefined
    let ownBest = ''
    let until = 0

    new ResizeObserver(([size]) => {
        const rows = Math.floor(size.contentRect.height / parseFloat(getComputedStyle(board).lineHeight))
        if (capacity === rows) return
        capacity = rows
        if (previous) showStandings(board, previous, capacity)
    }).observe(board)

    button.onclick = () => {
        dialog.showModal()
        scroll.scrollTop = 0
    }

    function start(name?: string) {
        button.hidden = name === undefined
        board.hidden = name === undefined
        board.replaceChildren()
        document.getElementById('day-room')!.textContent = name ?? ''
        results.replaceChildren()
        message.textContent = ownBest = ''
        clock.textContent = ''
        previous = undefined
        until = 0
    }

    function update(view: TrackDayView) {
        const time = roomTime(view.elapsedMs)
        if (clock.textContent !== time) clock.textContent = time
        if (previous !== view.entries) {
            previous = view.entries
            showStandings(board, previous, capacity)
            const leader = previous[0]?.best ?? null
            results.replaceChildren(...previous.map((entry, index) => resultRow(entry, index + 1, leader)))
            const personal = previous.find(entry => entry.mine)?.best
            ownBest = personal == null ? 'Мой лучший: —' : 'Мой лучший: ' + lapTime(personal)
        }
        const text = notice(view)
        if (message.textContent !== text) {
            message.textContent = text
            until = view.elapsedMs + 5000
        }
        const show = view.status === 'pending' || view.status === 'disconnected' || view.elapsedMs < until
        const summary = show && text ? text : ownBest
        if (best.textContent !== summary) best.textContent = summary
        return time
    }

    return { start, update }
}
