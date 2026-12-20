import { stepsPerSecond } from '../simulation/clock'
import type { Dynamics } from '../physics/dynamics'
import { brakeX, lanes, startX } from '../world/parking/lanes'
import type { Run } from '../simulation/recording'

const coast = { steering: 0, gear: 0, clutch: 1, throttle: 0, brake: 0, handbrake: 0 }

export class Trial implements Run {
    readonly steps: number
    readonly changes: Run['changes']

    constructor(readonly lane: number, readonly speed: number) {
        const brakeStep = Math.ceil((brakeX - startX) * 3.6 / speed * stepsPerSecond)
        this.steps = brakeStep + 2.5 * stepsPerSecond
        this.changes = [
            { step: 0, command: coast },
            { step: brakeStep, command: { ...coast, brake: .65 } }
        ]
    }

    get title() { return lanes[this.lane].name + ' · ' + this.speed + ' км/ч' }
}

export class Measurement {
    private readonly wheels = ['ПЛ','ПП','ЗЛ','ЗП'].map(name =>
        ({ name, compression: 0, load: 0, airborne: 0, lastMotion: 0 }))
    private elapsed = 0

    constructor(readonly trial: Trial) {}

    sample(car: Dynamics, step: number) {
        if (step >= this.trial.changes[1].step) return
        if (car.center.x > lanes[this.trial.lane].endX + 1.8) this.elapsed++
        for (const w of car.wheels) {
            const result = this.wheels[w.index]
            result.compression = Math.max(result.compression, w.travel)
            result.load = Math.max(result.load, w.appliedLoad)
            if (!w.appliedLoad) result.airborne++
            if (Math.abs(w.travel) > .001 || Math.abs(w.speed) > .02) result.lastMotion = this.elapsed
        }
    }

    rows() {
        return this.wheels.map(w => [
            w.name, (w.compression * 1000).toFixed(1), w.load.toFixed(),
            (w.airborne * 1000 / stepsPerSecond).toFixed(1),
            this.elapsed - w.lastMotion < stepsPerSecond / 4 ? '—' : (w.lastMotion / stepsPerSecond).toFixed(2)
        ])
    }
}

export type TrialReport = { lane: number, speed: number, title: string, rows: string[][] }

export function createTrials() {
    const dialog = document.querySelector<HTMLDialogElement>('#trials')!
    const lane = dialog.querySelector<HTMLSelectElement>('#lane')!
    const speed = dialog.querySelector<HTMLSelectElement>('#start-speed')!
    const reports = dialog.querySelector('#reports')!
    const drive = dialog.querySelector<HTMLButtonElement>('button[value="drive"]')!
    const profileTitle = dialog.querySelector('#profile-title')!
    const bars = dialog.querySelector<HTMLElement>('#profile-bars')!
    const maxHeight = Math.max(...lanes.flatMap(item => item.obstacles.map(obstacle => obstacle.height)))
    const history = new Map<number,TrialReport[]>()
    lanes.forEach((item, i) => lane.add(new Option(item.name, String(i))))

    function showProfile() {
        const { obstacles, curb } = lanes[Number(lane.value)]
        profileTitle.textContent = (curb ? 'Поребрики' : 'Кочки') + ' · ' + obstacles.length + ' шт. · Высота в мм'
        bars.classList.toggle('curbs', curb)
        bars.replaceChildren()
        for (const obstacle of obstacles) {
            const bar = document.createElement('span')
            bar.textContent = String(Math.round(obstacle.height * 1000))
            bar.style.setProperty('--height', 30 * obstacle.height / maxHeight + 'px')
            bars.append(bar)
        }
    }
    lane.onchange = showProfile

    function showReports() {
        reports.replaceChildren()
        for (const result of history.get(Number(speed.value)) ?? []) {
            const table = document.createElement('table')
            table.createCaption().textContent = result.title
            const header = table.createTHead().insertRow()
            for (const title of ['Колесо', 'Сжатие, мм', 'Пик, Н', 'Отрыв, мс', 'Затух., с']) {
                const th = document.createElement('th')
                th.textContent = title
                header.append(th)
            }
            const body = table.createTBody()
            for (const values of result.rows) {
                const row = body.insertRow()
                for (const value of values) row.insertCell().textContent = value
            }
            reports.append(table)
        }
    }
    speed.onchange = showReports

    function open(result?: TrialReport) {
        drive.hidden = !result
        if (result) {
            const trial = result
            lane.value = String(trial.lane)
            speed.value = String(trial.speed)
            const previous = history.get(trial.speed) ?? []
            history.set(trial.speed, [result, ...previous.slice(0,1)])
        }
        showProfile()
        showReports()
        dialog.returnValue = ''
        dialog.showModal()
    }
    return { dialog, open, read: () => ({ lane: Number(lane.value), speed: Number(speed.value) }) }
}
