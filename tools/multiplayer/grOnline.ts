import { grScenarios, runGrScenario } from './grRun'
import { grDetectionReport, grGap } from './grDetect'
import { drawScene, drawTrace } from './grView'
import { runGrNetwork, runGrRtc, type GrMode, type GrNetworkRun, type GrScope } from './grNetwork'
import type { GrLinkOptions } from './grLink'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const select = (id: string) => get<HTMLSelectElement>(id)
const scenario = select('scenario')
const transport = select('transport')
const repeat = get<HTMLInputElement>('repeat')
const rtcTrajectory = get<HTMLInputElement>('rtcTrajectory')
const mode = select('mode')
const scopeSelect = select('contacts')
const driver = select('driver')
const sample = select('sample')
const phase = select('phase')
const seed = get<HTMLInputElement>('seed')
const params = get<HTMLFieldSetElement>('params')
const compare = get<HTMLButtonElement>('run')
const position = get<HTMLInputElement>('position')
const play = get<HTMLButtonElement>('play')
const contact = get<HTMLButtonElement>('contact')
const reaction = get<HTMLButtonElement>('reaction')
const trajectory = get<HTMLButtonElement>('trajectory')
const peak = get<HTMLButtonElement>('peak')
const baselinePeak = get<HTMLButtonElement>('baselinePeak')
const forecast = select('forecast')
const actual = get<HTMLInputElement>('actual')
const reference = get<HTMLInputElement>('reference')
const track = get<HTMLCanvasElement>('track')
const trace = get<HTMLCanvasElement>('trace')
const notice = get('notice')
const result = get('result')
const episodeList = get('episodes')
const names = { predict: 'Прогноз', adaptive: 'Гибрид', wait: 'Хост' }
const modes: GrMode[] = ['predict', 'adaptive', 'wait']
const scopeNames = { first: 'Первый удар', episodes: 'Все эпизоды', trajectory: 'Все эпизоды + коррекция' }
let scopes: GrScope[] = []
const format = (n: number, digits = 1) => n.toFixed(digits).replace('.', ',')
const time = (ms: number | null) => ms === null ? '—' : format(ms, 0) + ' мс'
function distance(meters: number) {
    if (Math.abs(meters) >= 1) return format(meters, 2) + ' м'
    if (Math.abs(meters) >= .01) return format(meters * 100) + ' см'
    return format(Math.abs(meters) < .00005 ? 0 : meters * 1000) + ' мм'
}
function describeGap(gap: number) {
    return (gap >= 0 ? 'зазор ' : 'перекрытие ') + distance(Math.abs(gap))
}

const runs: Record<GrScope, GrNetworkRun[]> = { first: [], episodes: [], trajectory: [] }
let controller: AbortController | undefined
let animation = 0
let previous = 0
let cursor = 0
let overlap: number[] = []

function pause() {
    cancelAnimationFrame(animation)
    animation = 0
    play.textContent = 'Старт'
}

function current() {
    return runs[scopeSelect.value as GrScope][mode.selectedIndex]
}

type View = GrNetworkRun['owners'][number]

function visibleFrames(owner: View) {
    return forecast.value === 'baseline' ? owner.baselineFrames : owner.frames
}

function metrics(owner: View) {
    return forecast.value === 'baseline' ? owner.baseline : owner.predicted
}

function showRows(id: string, rows: string[][], column: number) {
    get(id).innerHTML = rows.map(row => '<tr>' + row.map((value, i) =>
        '<td' + (i === column ? ' class="active"' : '') + '>' + value + '</td>').join('') + '</tr>').join('')
}

function compareErrors(index: number) {
    const views = scopes.map(scope => runs[scope][mode.selectedIndex].owners[index])
    showRows('errors', [
        ['Позиция в конце', ...views.map(view => distance(view.finalErrorM))],
        ['Позиция, пик', ...views.map(view => distance(view.maxErrorM))],
        ['Курс, пик', ...views.map(view => format(view.maxYawErrorRad * 180 / Math.PI) + '°')],
        ['Момент на руле, пик', ...views.map(view => format(view.maxTorqueErrorNm, 2) + ' Н·м')],
    ], scopeSelect.selectedIndex + 1)

    const detail = get('detail')
    detail.textContent = driver.value + ' · ' + names[current().mode] +
        '. Ошибка владельца за 3 с не зависит от выбранного прогноза соперника.'
    if (scopes.includes('trajectory')) {
        const correction = runs.trajectory[mode.selectedIndex].owners[index].trajectory
        detail.textContent += correction
            ? ' В режиме «Все эпизоды + коррекция» сумма поправок траектории без толчка составила ' + distance(correction.distanceM) + '.'
            : ' В режиме «Все эпизоды + коррекция» поправка траектории не применялась.'
    }
}

function compareViews(owner: View, hasContact: boolean) {
    const { baseline, predicted } = owner
    const rows = [
        ['Пик перекрытия', distance(baseline.maxOverlapM), distance(predicted.maxOverlapM)],
        ['Момент пика', time(baseline.peakMs), time(predicted.peakMs)],
        ['Всего в перекрытии', time(baseline.overlapMs), time(predicted.overlapMs)],
        ['Макс. скачок', distance(baseline.maxCorrectionM), distance(predicted.maxCorrectionM)],
    ]
    if (!hasContact) rows.push(['Ложный сдвиг от импульса', distance(baseline.falseShiftM), distance(predicted.falseShiftM)])
    showRows('views', rows, forecast.value === 'baseline' ? 1 : 2)
    baselinePeak.disabled = baseline.peakMs === null
    peak.disabled = metrics(owner).peakMs === null
}

function showEpisodes(run: GrNetworkRun, owner: View) {
    const skipped = owner.events.filter(event => event.status === 'skipped').length
    const corrected = owner.events.filter(event => event.status === 'corrected').length
    const steps = run.episodes.reduce((sum, episode) => sum + episode.steps, 0)
    get('summary').textContent = 'Эпизодов ' + run.episodes.length + ', шагов с контактом ' + steps +
        '. У ' + driver.value + ' получено шагов ' + owner.events.length + ', уточнено ' + corrected +
        ', пропущено ' + skipped + '. Дублей отброшено ' + owner.duplicates + '.'
    const buttons = run.episodes.map(episode => {
        const button = document.createElement('button')
        const duration = episode.startMs === episode.endMs ? time(episode.startMs)
            : episode.startMs + '–' + time(episode.endMs)
        button.textContent = '№' + episode.id + ' · ' + duration + ' · шагов ' + episode.steps
        button.title = 'Суммарный нормальный импульс ' + format(episode.normalImpulse) +
            ' Н·с, сумма модулей касательных импульсов ' + format(episode.tangentImpulse) + ' Н·с'
        button.onclick = () => seek(episode.startMs)
        return button
    })
    episodeList.replaceChildren(...buttons)

    const contactFrames = run.reference.filter(frame => frame.contacts.length)
    const starts = contactFrames.filter(frame => frame.contacts.some(contact => contact.started))
    get('referenceSummary').textContent = 'Эталон · эпизодов ' + starts.length + ', шагов с контактом ' + contactFrames.length
    get('starts').replaceChildren(...starts.map(frame => {
        const button = document.createElement('button')
        button.textContent = time(frame.ms)
        button.onclick = () => seek(frame.ms)
        return button
    }))
}

function show(step: number) {
    const run = current()
    const owner = run.owners[driver.selectedIndex]
    const flags = owner.ghostFlags[step]
    position.valueAsNumber = step
    const frames = actual.checked ? run.frames : visibleFrames(owner)
    drawScene(track, frames, step, reference.checked ? run.reference : undefined, flags)
    drawTrace(trace, overlap, step)
    const frame = frames[step]
    run.episodes.forEach((episode, i) => {
        episodeList.children[i].classList.toggle('current', frame.ms >= episode.startMs && frame.ms <= episode.endMs)
    })
    get('time').textContent = time(frame.ms)
    const speeds = frame.cars.map((car, i) =>
        'AB'[i] + ' · ' + format(car.speed * 3.6) + ' км/ч' + (flags[i] ? ' · призрак' : ''))
    const correction = owner.trajectory
    const adjusting = correction && frame.ms >= correction.startMs && frame.ms <= correction.endMs
    get('status').textContent = speeds.join('  /  ') + (adjusting ? ' · Коррекция траектории ' + driver.value : '')
    const [a, b] = run.frames[step].cars
    const [first, second] = visibleFrames(owner)[step].cars
    const visible = flags.some(Boolean) ? 'контакт отключён' : describeGap(grGap(first, second))
    get('physical').textContent = 'Прогноз для ' + driver.value + ' · ' + visible +
        '. По позам владельцев · ' + describeGap(grGap(a, b)) + '.'
}

function seek(ms: number | null) {
    pause()
    const index = current().reference.findIndex(frame => frame.ms >= (ms ?? 0))
    show(index < 0 ? current().reference.length - 1 : index)
}

function describe() {
    const run = current()
    const i = driver.selectedIndex
    const owner = run.owners[i]
    overlap = visibleFrames(owner).map(({ cars }, step) =>
        owner.ghostFlags[step].some(Boolean) ? 0 : Math.max(0, -1000 * grGap(cars[0], cars[1])))
    const scene = grScenarios.find(item => item.id === run.id)!
    get('title').textContent = scene.title + ' · ' + 'AB'[i]
    get('description').textContent = scene.description
    get('comparison').innerHTML = runs[run.scope].map(item => {
        const view = item.owners[i]
        const delay = view.reactionMs === null || item.referenceMs === null
            ? (view.reactionMs === null ? '—' : 'Ложный')
            : time(view.reactionMs - item.referenceMs)
        const selected = item === run ? 'selected' : ''
        return '<tr class="' + selected + '"><td>' + names[item.mode] + '</td><td>' +
            delay + '</td><td>' + distance(metrics(view).maxOverlapM) + '</td></tr>'
    }).join('')
    get('caption').textContent = 'Отклик учитывает только первый толчок относительно касания в эталоне. ' +
        'Пик перекрытия для прогноза «' + forecast.selectedOptions[0].text + '».'
    const timeline = [
        ['Первое касание эталона', time(run.referenceMs)],
        ['Первая заявка водителя', time(owner.claimMs)],
        ['Первое касание по хосту', time(run.contactMs)],
        ['Первое решение хоста', time(run.hostMs)],
        ['Первый ответ', time(owner.decisionMs)],
        ['Первый отклик', time(owner.reactionMs)],
        ['Зазор при отклике', owner.gapM === null ? '—' : distance(owner.gapM)],
        ['Макс. сдвиг по решению хоста', distance(owner.correctionM)],
        ['Без контактов у пары', time(owner.ghostMs)],
    ]
    const correction = owner.trajectory
    trajectory.hidden = !correction
    if (correction) {
        timeline.push(
            ['Коррекция траектории', correction.startMs + '–' + time(correction.endMs)],
            ['Сумма сдвигов', distance(correction.distanceM)],
            ['Макс. сдвиг за шаг', distance(correction.maxStepM)],
        )
    } else if (run.scope === 'trajectory') {
        timeline.push(['Коррекция траектории', 'Не применялась'])
    }

    get('timeline').innerHTML = timeline.map(([title, value]) =>
        '<div><dt>' + title + '</dt><dd>' + value + '</dd></div>').join('')
    get('verdict').textContent = run.hostStatus + ' · ' + owner.status
    compareErrors(i)
    showEpisodes(run, owner)
    const stats = run.stats
    get('help').textContent = 'Пунктир — локальный эталон. ' +
        'Отправлено пакетов ' + stats.sent + ', получено ' + stats.received +
        ', отброшено снимков ' + stats.dropped + ', повторов событий ' + stats.retries + '.'
    contact.disabled = run.referenceMs === null
    reaction.disabled = owner.reactionMs === null
    compareViews(owner, run.referenceMs !== null)
    show(position.valueAsNumber)
}

function advance(now: number) {
    const frames = current().reference
    cursor += (now - previous) * Number(select('rate').value) / (frames[1].ms - frames[0].ms)
    previous = now
    show(Math.min(frames.length - 1, Math.floor(cursor)))
    if (cursor >= frames.length - 1) pause()
    else animation = requestAnimationFrame(advance)
}

function settings(): GrLinkOptions {
    const direction = select('cut').value
    return {
        delayMs: Number(select('rtt').value) / 2,
        jitterMs: Number(select('jitter').value),
        lossPercent: Number(select('loss').value),
        seed: seed.valueAsNumber,
        phaseMs: Number(phase.value),
        repeatDecisions: repeat.checked,
        cut: direction === 'none' ? undefined : {
            owner: 0, fromMs: 500, toMs: 1300, direction: direction as 'up' | 'down' | 'both'
        }
    }
}

function prepareScopes(includeTrajectory: boolean) {
    const previousScope = scopeSelect.value as GrScope
    scopes = ['first', 'episodes']
    if (includeTrajectory) scopes.push('trajectory')

    scopeSelect.replaceChildren(...scopes.map(scope => new Option(scopeNames[scope], scope)))
    scopeSelect.value = scopes.includes(previousScope) ? previousScope : 'episodes'
    get('errorHeadings').replaceChildren(...['Ошибка', ...scopes.map(scope => scopeNames[scope])].map(label => {
        const heading = document.createElement('th')
        heading.textContent = label
        return heading
    }))
    for (const records of Object.values(runs)) records.length = 0
}

async function startComparison() {
    if (controller) {
        controller.abort()
        return
    }
    if (!seed.reportValidity()) return
    pause()
    const options = settings()
    const id = scenario.value
    const rtc = transport.value === 'rtc'
    get('rtcOptions').hidden = !rtc
    const pending = new AbortController()
    controller = pending
    params.disabled = scenario.disabled = transport.disabled = repeat.disabled = rtcTrajectory.disabled = true
    compare.textContent = 'Отменить'
    result.hidden = true
    try {
        prepareScopes(!rtc || rtcTrajectory.checked)
        let count = 0
        for (const scope of scopes) {
            const label = scopeNames[scope]
            for (const key of modes) {
                notice.textContent = [transport.selectedOptions[0].text, label, names[key],
                    ++count + ' из ' + scopes.length * modes.length + '…'].join(' · ')
                await new Promise<void>(resolve => setTimeout(resolve, 16))
                pending.signal.throwIfAborted()
                const run = rtc ? await runGrRtc(id, key, options, pending.signal, scope)
                    : runGrNetwork(id, key, options, scope)
                runs[scope].push(run)
            }
        }
        pending.signal.throwIfAborted()
        notice.textContent = rtc
            ? 'WebRTC на этом ПК · отдельных проездов ' + count + '. Задержки и потери добавлены программно. Время доставки может различаться.'
            : 'Модель сети · три режима контактов и три способа реакции. Снимки отправляются раз в 20 мс.'
        result.hidden = false
        position.max = String(current().reference.length - 1)
        position.valueAsNumber = 0
        describe()
        seek(current().referenceMs ?? 1200)
    } catch (error) {
        notice.textContent = pending.signal.aborted ? 'Сравнение остановлено.' : 'Ошибка опыта. ' + String(error)
    } finally {
        controller = undefined
        params.disabled = scenario.disabled = transport.disabled = repeat.disabled = rtcTrajectory.disabled = false
        compare.textContent = 'Сравнить'
    }
}

function showPhases() {
    const report = grDetectionReport(runGrScenario(sample.value).frames)
    get('count').textContent = 'Эпизодов в эталоне · ' + report.reference
    const rows = report.phases.map(p => '<tr>' + [p.phaseMs, p.sampled, p.swept, p.reported,
        p.missed + ' / ' + p.reportedMissed, p.falseHits + ' / ' + p.reportedFalseHits]
        .map(value => '<td>' + value + '</td>').join('') + '</tr>')
    get('phases').innerHTML = '<table><thead><tr><th>Фаза, мс</th><th>По снимкам</th><th>Между ними</th>' +
        '<th>Заявки</th><th>Пропуски</th><th>Ложные</th></tr></thead><tbody>' + rows.join('') + '</tbody></table>'
    get('explanation').textContent = 'На одной записи меняется сдвиг сетки отправки. Водитель видит свою машину и прогноз соперника. Достаточно заявки любого из двух. В последних столбцах первое число относится к поиску между снимками, второе — к заявкам.'
}

for (const item of grScenarios) {
    if (item.drivers.length === 2) scenario.add(new Option(item.title, item.id))
    if (item.drivers.length >= 2) sample.add(new Option(item.title, item.id))
}
scenario.value = 'spin'
sample.value = 'touch'
for (let ms = 0; ms < 20; ms += 2) phase.add(new Option(String(ms)))
phase.value = '12'
for (const id of 'AB') driver.add(new Option('Водитель ' + id, id))
for (const field of [scenario, params, transport, repeat, rtcTrajectory]) field.onchange = () => {
    get('rtcOptions').hidden = transport.value !== 'rtc'
    pause()
    result.hidden = true
    notice.textContent = 'Настройки изменены. Нажмите «Сравнить» для нового расчёта.'
}
compare.onclick = startComparison
contact.onclick = () => seek(current().referenceMs)
reaction.onclick = () => seek(current().owners[driver.selectedIndex].reactionMs)
trajectory.onclick = () => seek(current().owners[driver.selectedIndex].trajectory?.startMs ?? null)
peak.onclick = () => seek(metrics(current().owners[driver.selectedIndex]).peakMs)
baselinePeak.onclick = () => seek(current().owners[driver.selectedIndex].baseline.peakMs)
forecast.onchange = () => {
    actual.checked = false
    describe()
}
position.oninput = () => {
    pause()
    show(position.valueAsNumber)
}
trace.onclick = event => {
    pause()
    show(Math.round(event.offsetX / trace.clientWidth * Number(position.max)))
}
scopeSelect.onchange = mode.onchange = driver.onchange = reference.onchange = actual.onchange = describe
play.onclick = () => {
    if (animation) return pause()
    cursor = position.value === position.max ? 0 : position.valueAsNumber
    previous = performance.now()
    play.textContent = 'Пауза'
    animation = requestAnimationFrame(advance)
}
get('save').onclick = () => {
    const blob = new Blob([JSON.stringify({ transport: transport.value, runs: scopes.flatMap(scope => runs[scope]) })], { type: 'application/json' })
    const link = document.createElement('a')
    link.download = 'gr86-' + scenario.value + '-' + transport.value + '.json'
    link.href = URL.createObjectURL(blob)
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
const diagnostics = get<HTMLDetailsElement>('diagnostics')
diagnostics.ontoggle = () => {
    if (diagnostics.open) showPhases()
}
sample.onchange = showPhases
window.onresize = () => {
    if (!result.hidden) show(position.valueAsNumber)
}
document.onvisibilitychange = () => {
    if (document.hidden) {
        pause()
        controller?.abort()
    }
}
window.onpagehide = () => controller?.abort()
startComparison()
