import { grScenarios, runGrScenario } from './grRun'
import { colors, drawScene, drawTrace } from './grView'
import { steeringLock } from '../../src/vehicle/coupe'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const scenario = get<HTMLSelectElement>('scenario')
const rate = get<HTMLSelectElement>('rate')
const reference = get<HTMLInputElement>('reference')
const position = get<HTMLInputElement>('position')
const play = get<HTMLButtonElement>('play')
const impact = get<HTMLButtonElement>('impact')
const next = get<HTMLButtonElement>('next')
const track = get<HTMLCanvasElement>('track')
const trace = get<HTMLCanvasElement>('trace')
function format(value: number, digits = 1) {
    const rounded = value.toFixed(digits)
    return (Number(rounded) === 0 ? Math.abs(value).toFixed(digits) : rounded).replace('.', ',')
}
const degrees = 180 / Math.PI

function record(id: string) {
    const run = runGrScenario(id)
    const baseline = runGrScenario(id, false)
    const impulses = run.frames.map(frame => frame.contacts.reduce((sum, c) => sum + c.normalImpulse, 0))
    const first = impulses.findIndex(value => value > 0)
    const starts = run.frames.flatMap((frame, index) => frame.contacts.some(c => c.started) ? [index] : [])
    return { run, baseline, impulses, first, starts }
}

let data: ReturnType<typeof record>
let animation = 0
let cursor = 0
let previous = 0

function pause() {
    cancelAnimationFrame(animation)
    animation = 0
    play.textContent = 'Старт'
}

function show(step: number) {
    const { run, baseline, impulses } = data
    const frame = run.frames[step]
    position.valueAsNumber = step
    next.disabled = !data.starts.some(index => index > step)
    drawScene(track, run.frames, step, reference.checked ? baseline.frames : undefined)
    drawTrace(trace, impulses, step)
    get('time').textContent = format(frame.ms / 1000, 3) + ' с'
    get('impulse').textContent = format(impulses[step])
    const row = (title: string, value: (car: typeof frame.cars[number], i: number) => string) =>
        '<tr><td>' + title + '</td>' + frame.cars.map((car, i) => '<td>' + value(car, i) + '</td>').join('') + '</tr>'
    const control = baseline.frames[step].cars
    get('values').innerHTML = [
        row('Скорость, км/ч', car => format(car.speed * 3.6)),
        row('Вращение, °/с', car => format(car.yawRate * degrees)),
        row('Руль, °', car => format(car.steering * steeringLock)),
        row('Тормоз, %', car => format(car.brake * 100, 0)),
        row('Момент, Н·м', car => format(car.torqueNm, 2)),
        row('Δ момента, Н·м', (car, i) => format(car.torqueNm - control[i].torqueNm, 2)),
        row('Δ позиции, м', (car, i) => format(Math.hypot(car.x - control[i].x, car.z - control[i].z), 2)),
    ].join('')
    get('status').textContent = frame.contacts.map(c =>
        'ABC'[c.a] + '–' + 'ABC'[c.b] + ' · ' + format(c.depth * 1000) + ' мм · трение ' +
        format(c.tangentImpulse) + ' Н·с').join(' / ') || 'Кузова вне контакта'
}

function loadScenario() {
    pause()
    const selected = grScenarios[scenario.selectedIndex]
    get('description').textContent = selected.description
    data = record(selected.id)
    const { run, first, impulses, baseline } = data
    const contacts = run.frames.flatMap(frame => frame.contacts)
    const peakTorque = Math.max(...run.frames.flatMap((frame, step) =>
        frame.cars.map((car, i) => Math.abs(car.torqueNm - baseline.frames[step].cars[i].torqueNm))))
    const summary = [
        ['Первый импульс', first < 0 ? '—' : run.frames[first].ms + ' мс'],
        ['Эпизодов контакта', contacts.filter(c => c.started).length],
        ['Время в контакте', run.frames.filter(f => f.contacts.length).length * run.stepMs + ' мс'],
        ['Пик за шаг', format(Math.max(...impulses)) + ' Н·с'],
        ['Перекрытие до коррекции', format(Math.max(0, ...contacts.map(c => c.depth)) * 1000) + ' мм'],
        ['Пик |Δ момента|', format(peakTorque, 2) + ' Н·м'],
        ['Расчёт с записью', format(run.elapsedMs) + ' мс'],
    ]
    get('summary').innerHTML = summary.map(([name, value]) =>
        '<div><dt>' + name + '</dt><dd>' + value + '</dd></div>').join('')
    get('head').innerHTML = '<tr><th></th>' + run.frames[0].cars.map((_, i) =>
        '<th style="color:' + colors[i] + '">' + 'ABC'[i] + '</th>').join('') + '</tr>'
    position.max = String(run.frames.length - 1)
    impact.disabled = first < 0
    show(Math.max(first, 0))
}

function advance(now: number) {
    cursor += (now - previous) * Number(rate.value) / data.run.stepMs
    previous = now
    const last = data.run.frames.length - 1
    show(Math.min(last, Math.floor(cursor)))
    if (cursor >= last) pause()
    else animation = requestAnimationFrame(advance)
}

play.onclick = () => {
    if (animation) return pause()
    cursor = position.value === position.max ? 0 : position.valueAsNumber
    previous = performance.now()
    play.textContent = 'Пауза'
    animation = requestAnimationFrame(advance)
}
function seek(step: number) {
    pause()
    show(step)
}
impact.onclick = () => seek(data.first)
next.onclick = () => {
    const index = data.starts.find(step => step > position.valueAsNumber)
    if (index !== undefined) seek(index)
}
position.oninput = () => seek(position.valueAsNumber)
trace.onclick = event => seek(Math.round(event.offsetX / trace.clientWidth * Number(position.max)))
reference.onchange = () => show(position.valueAsNumber)
window.onresize = () => show(position.valueAsNumber)
get('save').onclick = () => {
    const blob = new Blob([JSON.stringify({ scenario: scenario.value, ...data })], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'gr86-' + scenario.value + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
for (const item of grScenarios) scenario.add(new Option(item.title, item.id))
scenario.onchange = loadScenario
loadScenario()
