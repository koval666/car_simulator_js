import { runExperiment } from './experiment.js'
import { ENCOUNTER_MS, gap } from './contact.js'
import { cameraFor, drawTrack } from './trackView.js'

const $ = id => document.getElementById(id)
const panels = [...document.querySelectorAll('.pair section')]
const names = ['Прогноз', 'Ожидание']
const actors = { host: 'Хост', reference: 'Эталон', A: 'A', B: 'B' }
let runs, driver = 0, cursor = 0, animation, lastTick
const markers = []
const time = ms => ms == null ? '—' : Math.round(ms) + ' мс'
const cm = new Intl.NumberFormat('ru', { maximumFractionDigits: 1, signDisplay: 'negative' })
const distance = m => m == null ? '—' : cm.format(m * 100) + ' см'

function render() {
    const index = Math.round(cursor / runs[0].stepMs)
    const frames = runs.map(run => run.frames[index])
    const view = driver === 0 ? 'A' : 'B'
    const camera = cameraFor(frames, view)
    const atMs = frames[0].timeMs
    $('clock').value = atMs
    $('stamp').textContent = time(atMs - ENCOUNTER_MS)
    panels.forEach((panel, i) => {
        const cars = frames[i][view]
        const reference = frames[i].reference
        drawTrack(panel.querySelector('canvas'), camera, cars, reference, driver)
        const error = Math.hypot(cars[driver].x - reference[driver].x, cars[driver].y - reference[driver].y)
        const separation = gap(cars[0], cars[1])
        const label = separation > -0.0005 ? 'Зазор' : 'Перекрытие'
        panel.querySelector('.readout').innerHTML = `<span>${label} · ${distance(Math.abs(separation))}</span><b>Ошибка ${view} · ${distance(error)}</b>`
    })
    for (const marker of markers) marker.button.classList.toggle('future', marker.atMs > atMs)
}

function pause() {
    cancelAnimationFrame(animation)
    animation = null
    $('play').textContent = cursor >= runs[0].durationMs ? 'Сначала' : 'Смотреть'
}

function seek(atMs) {
    cursor = Math.max(0, Math.min(atMs, runs[0].durationMs))
    pause()
    render()
}

function tick(now) {
    cursor = Math.min(runs[0].durationMs, cursor + (now - lastTick) * Number($('rate').value))
    lastTick = now
    render()
    if (cursor < runs[0].durationMs) animation = requestAnimationFrame(tick)
    else pause()
}

function showReport() {
    const peaks = runs.map(run => Math.max(...run.drivers.map(d => d.peakDivergenceM)))
    const falseHits = runs[0].drivers.filter(d => d.impulses > 0 && runs[0].contactMs == null)
    const finding = $('finding')
    finding.classList.toggle('error', falseHits.length > 0)
    finding.textContent = falseHits.length
        ? `Эталонные машины разъехались. Ложных откликов с прогнозом — ${falseHits.length} из 2.`
        : `Максимальная ошибка положения у двух водителей с прогнозом — ${distance(peaks[0])}, при ожидании — ${distance(peaks[1])}.`
    const logs = document.querySelector('.logs')
    logs.replaceChildren()
    markers.length = 0
    $('results').replaceChildren()
    runs.forEach(({ drivers, events, stats }, i) => {
        const section = document.createElement('section')
        const title = document.createElement('h2')
        title.textContent = names[i] + ' · события'
        section.append(title)
        drivers.forEach((d, id) => {
            const row = $('results').insertRow()
            const correction = d.correctionM > 0 ? distance(d.correctionM) + ' / ' + time(d.correctionMs) : distance(d.correctionM)
            const values = [names[i], id === 0 ? 'A' : 'B', time(d.reactionMs), time(d.decisionMs),
                distance(d.gapM), correction, distance(d.peakDivergenceM), distance(d.divergenceM)]
            for (const value of values) row.insertCell().textContent = value
        })
        for (const { timeMs, actor, text } of events) {
            const button = document.createElement('button')
            const timestamp = document.createElement('time')
            timestamp.textContent = time(timeMs - ENCOUNTER_MS)
            button.append(timestamp, (actors[actor] ?? actor) + ' · ' + text)
            button.onclick = () => seek(timeMs)
            section.append(button)
            markers.push({ button, atMs: timeMs })
        }
        const summary = document.createElement('p')
        summary.textContent = drivers.map((d, id) => (id ? 'B' : 'A') + ' · ' + d.status).join(' / ')
            + ` · Потерь ${stats.lost}, повторов ${stats.retries}`
        section.append(summary)
        logs.append(section)
    })
}

function compare() {
    if (!$('setup').reportValidity()) return
    const parameters = {
        scenario: $('scenario').value, disconnect: $('cut').value, rttMs: Number($('rtt').value),
        lossPct: Number($('loss').value), seed: Number($('seed').value), oneWay: $('direction').value === 'one',
        relayMs: Number($('relay').value), acceleration: $('forecast').value === 'acceleration'
    }
    runs = ['predict', 'wait'].map(mode => runExperiment({ ...parameters, mode }))
    $('clock').max = runs[0].durationMs
    $('clock').step = runs[0].stepMs
    $('impact').textContent = parameters.scenario === 'miss' ? 'К сближению' : 'К контакту'
    showReport()
    seek(ENCOUNTER_MS - 350)
}

$('setup').onsubmit = event => event.preventDefault()
$('setup').onchange = compare
$('clock').oninput = () => seek(Number($('clock').value))
$('impact').onclick = () => seek(ENCOUNTER_MS)
$('peak').onclick = () => {
    const view = driver === 0 ? 'A' : 'B'
    let peak = 0
    let atMs = ENCOUNTER_MS
    for (const run of runs) {
        for (const frame of run.frames) {
            const pose = frame[view][driver]
            const target = frame.reference[driver]
            const error = Math.hypot(pose.x - target.x, pose.y - target.y)
            if (error > peak) {
                peak = error
                atMs = frame.timeMs
            }
        }
    }
    seek(atMs)
}
$('play').onclick = () => {
    if (animation) return pause()
    if (cursor >= runs[0].durationMs) cursor = 0
    lastTick = performance.now()
    $('play').textContent = 'Пауза'
    animation = requestAnimationFrame(tick)
}
for (const [id, button] of [$('driverA'), $('driverB')].entries()) {
    button.onclick = () => {
        driver = id
        $('driverA').setAttribute('aria-pressed', String(id === 0))
        $('driverB').setAttribute('aria-pressed', String(id === 1))
        render()
    }
}
window.addEventListener('resize', render)
document.addEventListener('visibilitychange', () => { if (document.hidden) pause() })
compare()
