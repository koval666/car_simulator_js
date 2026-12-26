import { lapTime } from '../timing/lapRecord'
import type { LapResult } from '../timing/lapTimer'
import type { Display } from '../simulation/simulationProtocol'
import type { TimeAttack } from '../scenarios/timeAttack'

const element = (id: string) => document.getElementById(id)!
const panel = element('lap-panel')
const sectors = panel.querySelectorAll('#lap-splits span')
const results = element('lap-list')
const dialog = document.querySelector<HTMLDialogElement>('#laps')!
const open = document.querySelector<HTMLButtonElement>('#open-laps')!
const reference = element('lap-reference')

open.onclick = () => {
    dialog.showModal()
    dialog.scrollTop = 0
}
dialog.onclose = () => open.focus({ preventScroll: true })

function display(id: string, value: string) {
    const field = element(id)
    if (field.textContent !== value) field.textContent = value
}

function signed(ms: number) {
    return (ms > 0 ? '+' : '') + (ms / 1000).toFixed(3)
}

export function displayDelta(ms?: number) {
    if (ms === undefined && reference.hidden) return
    reference.hidden = ms === undefined
    reference.className = !ms ? '' : ms < 0 ? 'ahead' : 'behind'
    reference.style.setProperty('--delta', Math.min(1000, Math.abs(ms ?? 0)) / 20 + '%')
    display('lap-delta', ms === undefined ? '' : signed(ms))
}

function createRow(result: LapResult) {
    const row = document.createElement('details')
    const summary = document.createElement('summary')
    const number = document.createElement('b')
    number.textContent = String(result.lap)
    const total = document.createElement('b')
    total.textContent = result.invalid || lapTime(result.time)
    row.classList.toggle('invalid', !!result.invalid)
    const breakdown = document.createElement('div')
    summary.append(number)
    for (let i = 0; i < 3; i++) {
        const cell = document.createElement('span')
        cell.textContent = result.sectors[i]?.toFixed(3) ?? '—'
        summary.append(cell)
        const part = document.createElement('span')
        part.textContent = 'S' + (i + 1) + ' · ' + cell.textContent
        breakdown.append(part)
    }
    summary.append(total)
    row.append(summary, breakdown)
    return row
}

function finishMessage(result: LapResult, replay: boolean, previous?: number, temporary?: boolean) {
    if (result.time === undefined) return 'Круг ' + result.lap + ' · ' + result.invalid
    let label = 'Круг ' + result.lap
    if (!replay) {
        if (previous === undefined) label = temporary ? 'Первый во вкладке' : 'Первый результат'
        else if (result.time < previous) label = temporary ? 'Рекорд вкладки' : 'Личный рекорд'
        else if (result.improved) label = 'Лучший в заезде'
    }
    const difference = previous === undefined ? '' : '  ' + signed(Math.round((result.time - previous) * 1000))
    return label + ' · ' + lapTime(result.time) + difference
}

export class LapPanel {
    private replay = false
    private room = false
    private message = ''
    private splitCount = 0
    private currentLap = 0
    private until = 0

    start(title: string,
        circuit: boolean,
        replay: boolean,
        room: boolean) {

        this.replay = replay
        this.room = room
        results.replaceChildren()
        element('laps-title').textContent = title
        open.hidden = !circuit
        panel.hidden = !circuit && !room
        element('room-best').hidden = !room
        element('room-best').textContent = ''
        open.disabled = true
        open.textContent = 'Круги · Пока нет результатов'
        this.currentLap = this.splitCount = this.until = 0
        this.message = ''
        displayDelta()
    }

    accept(data: Display, record: TimeAttack, previous?: number) {
        const timing = data.timing
        if (!timing) return
        const { lap, current, invalid, best } = timing
        if (lap !== this.currentLap) {
            this.currentLap = lap
            this.splitCount = this.until = 0
        }
        if (this.room && record.personalBest !== previous && record.personalBest !== undefined) {
            this.message = (record.temporary ? 'Рекорд вкладки' : 'Личный рекорд') + ' · ' + lapTime(record.personalBest)
            this.until = 4
        }
        if (data.results && !this.room) {
            for (const result of data.results) {
                const row = createRow(result)
                if (result.improved) {
                    results.querySelector('.best')?.classList.remove('best')
                    row.classList.add('best')
                }
                results.prepend(row)
                this.message = finishMessage(result, this.replay, previous, record.temporary)
            }
            this.until = 4
            open.disabled = false
            open.textContent = 'Круги · ' + results.childElementCount + (best === undefined ? '' : '   /   ' + lapTime(best))
            element('session-best').textContent = best === undefined ? '—' : lapTime(best)
            element('record-kind').textContent = record.temporary ? 'Лучший во вкладке' : 'Личный рекорд'
            element('personal-best').textContent = record.personalBest === undefined ? '—' : lapTime(record.personalBest)
        }
        if (timing.sectors.length > this.splitCount) {
            this.splitCount = timing.sectors.length
            if (current >= this.until) {
                this.message = 'S' + this.splitCount + ' · ' + timing.sectors.at(-1)!.toFixed(3) + ' с'
                this.until = current + 2
            }
        }
        const { drive } = data.instruments
        if (invalid || drive.stalled || drive.cranking) this.until = 0
        panel.classList.toggle('invalid', !!invalid && !!lap)
        display('lap-number', lap ? 'КРУГ ' + lap : 'ВЫЕЗД')
        display('lap-clock', lap ? lapTime(current) : 'До линии')
        display('lap-state', lap ? invalid || (current < this.until ? this.message : '') : '')
        element('lap-splits').hidden = !lap || !!invalid
        sectors.forEach((cell, i) => {
            const state = i < this.splitCount ? 'done' : i === this.splitCount ? 'active' : ''
            if (cell.className !== state) cell.className = state
        })
    }
}
