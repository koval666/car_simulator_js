import type { TrackDayEntry, TrackDayView } from '../multiplayer/trackDay'
import { paintHex } from '../profile'
import { lapTime } from '../timing/lapRecord'

function roomTime(ms: number) {
    const seconds = Math.floor(ms / 1000)
    const minutes = Math.floor(seconds / 60)
    return Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0')
        + ':' + String(seconds % 60).padStart(2, '0')
}

function resultRow(entry: TrackDayEntry,
    place: number,
    leader: number | null) {

    const row = document.createElement('tr')
    row.classList.toggle('mine', entry.mine)
    row.classList.toggle('left', entry.slot === null)
    row.insertCell().textContent = entry.best === null ? '—' : String(place)
    const driver = row.insertCell()
    const name = document.createElement('bdi')
    name.textContent = entry.nickname
    const mark = document.createElement('small')
    const state = entry.slot === null ? 'Вышел · ' + entry.id.slice(0, 4) : '№' + (entry.slot + 1)
    mark.textContent = entry.mine ? state + ' · Вы' : state
    driver.style.setProperty('--paint', '#' + paintHex(entry.color).toString(16).padStart(6, '0'))
    driver.append(name, mark)
    row.insertCell().textContent = entry.best === null ? '—' : lapTime(entry.best)
    row.insertCell().textContent = entry.best === null || leader === null || place === 1
        ? '—' : '+' + (entry.best - leader).toFixed(3)
    return row
}

function notice(view: TrackDayView) {
    switch (view.status) {
        case 'pending': return 'Круг ' + view.lap + ' · Ждём подтверждения'
        case 'confirmed': return 'Круг ' + view.lap + ' зачтён · ' + lapTime(view.lastTime ?? undefined)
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
    const best = document.getElementById('room-best')!
    const message = document.getElementById('day-notice')!
    let previous: TrackDayView['entries'] | undefined
    let ownBest = ''
    let until = 0

    button.onclick = () => {
        dialog.showModal()
        dialog.scrollTop = 0
    }

    function start(name?: string) {
        button.hidden = name === undefined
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
            const leader = previous[0]?.best ?? null
            results.replaceChildren(...previous.map((entry, index) => resultRow(entry, index + 1, leader)))
            const personal = previous.find(entry => entry.mine)?.best
            ownBest = personal == null ? 'Мой лучший · —' : 'Мой лучший · ' + lapTime(personal)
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
