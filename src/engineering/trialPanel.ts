import type { TrialReport } from '../scenarios/trials'
import { lanes } from '../world/parking/lanes'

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
