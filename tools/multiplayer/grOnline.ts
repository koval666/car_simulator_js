import { grScenarios, runGrScenario } from './grRun'
import { grDetectionReport, grGap } from './grDetect'
import { drawScene, drawTrace, sampleGrFrame, type RivalPlayback } from './grView'
import { limitVisiblePose, type SmoothedView } from './grSmoothing'
import { runGrNetwork, runGrRtc, type GrMode, type GrNetworkRun, type GrScope } from './grNetwork'
import type { GrLinkOptions } from './grLink'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const select = (id: string) => get<HTMLSelectElement>(id)
const scenario = select('scenario')
const transport = select('transport')
const repeat = get<HTMLInputElement>('repeat')
const rtcTrajectory = get<HTMLInputElement>('rtcTrajectory')
const mode = select('mode')
const experiment = select('experiment')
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
const jump = get<HTMLButtonElement>('jump')
const offset = get<HTMLButtonElement>('offset')
const baselinePeak = get<HTMLButtonElement>('baselinePeak')
const forecast = select('forecast')
const raw = get<HTMLInputElement>('raw')
const smooth = get<HTMLInputElement>('smooth')
const actual = get<HTMLInputElement>('actual')
const reference = get<HTMLInputElement>('reference')
const track = get<HTMLCanvasElement>('track')
const trace = get<HTMLCanvasElement>('trace')
const notice = get('notice')
const result = get('result')
const episodeList = get('episodes')
const names = { predict: 'Прогноз', adaptive: 'Гибрид', wait: 'Хост' }
const modes: GrMode[] = ['predict', 'adaptive', 'wait']
const scopeNames = {
    first: 'Первый удар', episodes: 'Все эпизоды', trajectory: 'Все эпизоды + коррекция',
    rollback: 'Откат владельца', opponent: 'Физика соперника',
}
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

const runs: Record<GrScope, GrNetworkRun[]> = { first: [], episodes: [], trajectory: [], rollback: [], opponent: [] }
let controller: AbortController | undefined
let animation = 0
let previous = 0
let cursor = 0
let overlap: number[] = []
let rival: RivalPlayback | undefined

function pause() {
    cancelAnimationFrame(animation)
    animation = 0
    play.textContent = 'Старт'
}

function selectedRun(scope: GrScope) {
    return runs[scope].find(run => run.mode === mode.value)!
}

function current() {
    return selectedRun(scopeSelect.value as GrScope)
}

type View = GrNetworkRun['owners'][number]

function forecastKey() {
    return forecast.value === 'baseline' ? 'baseline' : 'predicted'
}

function sourceFrames(owner: View) {
    return forecastKey() === 'baseline' ? owner.baselineFrames : owner.frames
}

function visibleFrames(run: GrNetworkRun) {
    if (actual.checked) return run.frames
    const owner = run.owners[driver.selectedIndex]
    return smooth.checked ? owner.smoothing[forecastKey()].frames : sourceFrames(owner)
}

function metrics(owner: View, key: keyof View['smoothing'] = forecastKey()) {
    return smooth.checked ? owner.smoothing[key] : owner[key]
}

function overlapTrace(run: GrNetworkRun) {
    const flags = run.owners[driver.selectedIndex].ghostFlags
    return visibleFrames(run).map(({ cars }, step) =>
        flags[step].some(Boolean) ? 0 : Math.max(0, -1000 * grGap(cars[0], cars[1])))
}

function viewLabel() {
    if (actual.checked) return 'Позы владельцев'
    return forecast.selectedOptions[0].text + (smooth.checked ? ' · со сглаживанием' : ' · без сглаживания')
}

function showRows(id: string, rows: string[][], column: number) {
    get(id).innerHTML = rows.map(row => '<tr>' + row.map((value, i) =>
        '<td' + (i === column ? ' class="active"' : '') + '>' + value + '</td>').join('') + '</tr>').join('')
}

function compareErrors(index: number) {
    const views = scopes.map(scope => selectedRun(scope).owners[index])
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
        const correction = selectedRun('trajectory').owners[index].trajectory
        detail.textContent += correction
            ? ' В режиме «Все эпизоды + коррекция» сумма поправок траектории без толчка составила ' + distance(correction.distanceM) + '.'
            : ' В режиме «Все эпизоды + коррекция» поправка траектории не применялась.'
    }
}

function rivalErrors(run: GrNetworkRun, index: number) {
    const owner = run.owners[index]
    const errors: number[] = []
    for (const [i, frame] of owner.frames.entries()) {
        if (owner.ghostFlags[i].some(Boolean)) continue
        const pose = frame.cars[1 - index]
        const target = run.frames[i].cars[1 - index]
        errors.push(Math.hypot(pose.x - target.x, pose.z - target.z))
    }
    if (!errors.length) return { peak: '—', p95: '—' }
    errors.sort((a, b) => a - b)
    return { peak: distance(errors.at(-1)!), p95: distance(errors[Math.ceil(.95 * errors.length) - 1]) }
}

function peakTorqueJump(run: GrNetworkRun, index: number) {
    let peak = 0
    for (let step = 1; step < run.frames.length; step++) {
        const current = run.frames[step].cars[index].torqueNm
        const previous = run.frames[step - 1].cars[index].torqueNm
        peak = Math.max(peak, Math.abs(current - previous))
    }
    return format(peak, 3) + ' Н·м'
}

function compareExperiment(index: number) {
    const extra = experiment.value as 'rollback' | 'opponent' | ''
    get('costs').hidden = !extra
    if (!extra) return

    const control = selectedRun('episodes')
    const trial = selectedRun(extra)
    const owner = trial.owners[index]
    const work = owner.opponent ?? owner.rollback!
    const bytes = (run: GrNetworkRun) => run.stats.traffic!.peers[index]
    const a = bytes(control)
    const b = bytes(trial)
    const before = rivalErrors(control, index)
    const after = rivalErrors(trial, index)
    const ms = (value: number) => format(value, 3) + ' мс'
    const size = (value: number) => value.toLocaleString('ru') + ' Б'
    const rate = (value: number) => format(value * 8 / 3000) + ' кбит/с'
    const rows = [
        ['Ошибка прогноза соперника, P95', before.p95, after.p95],
        ['Ошибка прогноза соперника, пик', before.peak, after.peak],
        ['Сдвиг владельца, пик', distance(control.owners[index].correctionM), distance(owner.correctionM)],
        ['Скачок сырого момента за 2 мс, пик', peakTorqueJump(control, index), peakTorqueJump(trial, index)],
        ['Скачок момента при подстановке, пик', '—', owner.rollback ? format(owner.rollback.maxTorqueJumpNm, 3) + ' Н·м' : '—'],
        ['Доп. шаги физики', '0', String(work.steps)],
        ['Доп. шаги за такт, пик', '0', String(work.maxSteps)],
        ['Доп. расчёт за 3 с', '—', ms(work.elapsedMs)],
        ['Доп. расчёт за такт, P95', '—', ms(work.p95CostMs)],
        ['Доп. расчёт за такт, пик', '—', ms(work.maxCostMs)],
        ['Снимки за 3 с в обе стороны', size(a.snapshots), size(b.snapshots)],
        ['Заявки, решения и статусы за 3 с', size(a.events), size(b.events)],
        ['Доп. байты команд за 3 с', size(a.commands), size(b.commands)],
        ['В среднем к хосту', rate(a.upstream), rate(b.upstream)],
        ['В среднем от хоста', rate(a.downstream), rate(b.downstream)],
    ]
    get('costTitle').textContent = 'Прогноз и затраты водителя ' + driver.value
    get('costExperiment').textContent = scopeNames[extra]
    get('costScope').textContent = 'Сравнение с позой владельца соперника на том же шаге. Прогноз с импульсом до сглаживания, без призраков.'
    showRows('costRows', rows, scopeSelect.selectedIndex + 1)
    get('costNote').textContent = owner.rollback
        ? 'Откатов ' + work.runs + ', пропусков ' + work.skips + '. Один локальный снимок занимает ' + size(owner.rollback.stateBytes) + '.'
        : 'Физика одной машины в радиусе 20 м. Используем руль и тормоз из последнего снимка. За такт считаем до одного шага.'
}

function compareViews(owner: View, hasContact: boolean) {
    const key = forecastKey()
    const source = owner[key]
    const filtered = owner.smoothing[key]
    const selected = metrics(owner)
    const baseline = metrics(owner, 'baseline')
    const predicted = metrics(owner, 'predicted')

    get('smoothingTitle').textContent = 'Прогноз «' + forecast.selectedOptions[0].text + '»'
    showRows('smoothing', [
        ['Макс. скачок', distance(source.maxCorrectionM), distance(filtered.maxCorrectionM)],
        ['Момент скачка', time(source.maxCorrectionMs), time(filtered.maxCorrectionMs)],
        ['Макс. расхождение с контактной позой', distance(source.maxContactOffsetM), distance(filtered.maxContactOffsetM)],
        ['Момент расхождения', time(source.maxContactOffsetMs), time(filtered.maxContactOffsetMs)],
        ['Макс. сдвиг от сглаживания', '—', distance(filtered.maxOffsetM)],
        ['Макс. поворот от сглаживания', '—', format(filtered.maxYawOffsetRad * 180 / Math.PI, 2) + '°'],
        ['Пик перекрытия', distance(source.maxOverlapM), distance(filtered.maxOverlapM)],
        ['Всего в перекрытии', time(source.overlapMs), time(filtered.overlapMs)],
    ], actual.checked ? -1 : smooth.checked ? 2 : 1)

    get('forecastTitle').textContent = smooth.checked ? 'Прогнозы со сглаживанием' : 'Прогнозы без сглаживания'
    const rows = [
        ['Пик перекрытия', distance(baseline.maxOverlapM), distance(predicted.maxOverlapM)],
        ['Момент пика', time(baseline.peakMs), time(predicted.peakMs)],
        ['Всего в перекрытии', time(baseline.overlapMs), time(predicted.overlapMs)],
        ['Макс. скачок', distance(baseline.maxCorrectionM), distance(predicted.maxCorrectionM)],
    ]
    if (!hasContact) rows.push(['Ложный сдвиг до сглаживания', distance(owner.baseline.falseShiftM), distance(owner.predicted.falseShiftM)])
    showRows('views', rows, actual.checked ? -1 : key === 'baseline' ? 1 : 2)
    baselinePeak.disabled = actual.checked || baseline.peakMs === null
    jump.disabled = actual.checked || selected.maxCorrectionMs === null
    offset.disabled = actual.checked || selected.maxContactOffsetMs === null
    peak.disabled = !overlap.some(value => value > 0)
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

function show(index: number) {
    cursor = index
    const run = current()
    const owner = run.owners[driver.selectedIndex]
    const step = Math.floor(cursor)
    const flags = owner.ghostFlags[step]
    position.valueAsNumber = step
    const frame = drawScene(track, visibleFrames(run), cursor, reference.checked ? run.reference : undefined,
        flags, run.frames, rival)
    drawTrace(trace, overlap, cursor)
    run.episodes.forEach((episode, i) => {
        episodeList.children[i].classList.toggle('current', frame.ms >= episode.startMs && frame.ms <= episode.endMs)
    })
    get('time').textContent = time(frame.ms)
    const speeds = frame.cars.map((car, i) =>
        'AB'[i] + ' · ' + format(car.speed * 3.6) + ' км/ч' + (flags[i] ? ' · призрак' : ''))
    const correction = owner.trajectory
    const adjusting = correction && frame.ms >= correction.startMs && frame.ms <= correction.endMs
    get('status').textContent = speeds.join('  /  ') + (adjusting ? ' · Коррекция траектории ' + driver.value : '')
    const [first, second] = frame.cars
    const gap = describeGap(grGap(first, second))
    const disabled = flags.some(Boolean) ? ' · контакт отключён' : ''
    const [a, b] = sampleGrFrame(run.frames, cursor).cars
    get('physical').textContent = actual.checked ? 'Позы владельцев · ' + gap + disabled
        : 'На экране у ' + driver.value + ' · ' + gap + disabled + '. По позам владельцев · ' + describeGap(grGap(a, b)) + '.'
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
    rival = actual.checked ? undefined : {
        car: 1 - i,
        steps: new Set(owner.smoothing[forecastKey()].resetSteps),
        smoothing: smooth.checked ? {
            source: sourceFrames(owner),
            limit: limitVisiblePose,
        } : undefined,
    }
    overlap = overlapTrace(run)
    get('traceCaption').textContent = 'Перекрытие без призраков · ' + viewLabel()
    const scene = grScenarios.find(item => item.id === run.id)!
    get('title').textContent = scene.title + ' · ' + 'AB'[i]
    get('description').textContent = scene.description
    get('comparison').innerHTML = runs[run.scope].map(item => {
        const view = item.owners[i]
        const delay = view.reactionMs === null || item.referenceMs === null
            ? (view.reactionMs === null ? '—' : 'Ложный')
            : time(view.reactionMs - item.referenceMs)
        const selected = item === run ? 'selected' : ''
        const peakM = actual.checked ? Math.max(...(item === run ? overlap : overlapTrace(item))) / 1000
            : metrics(view).maxOverlapM
        return '<tr class="' + selected + '"><td>' + names[item.mode] + '</td><td>' +
            delay + '</td><td>' + distance(peakM) + '</td></tr>'
    }).join('')
    get('caption').textContent = 'Отклик учитывает только первый толчок относительно касания в эталоне. ' +
        'Пик перекрытия · ' + viewLabel() + '.'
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
    compareExperiment(i)
    showEpisodes(run, owner)
    const stats = run.stats
    get('help').textContent = 'Пунктир — локальный эталон. ' +
        'Отправлено пакетов ' + stats.sent + ', получено ' + stats.received +
        ', отброшено снимков ' + stats.dropped + ', повторов событий ' + stats.retries + '.'
    contact.disabled = run.referenceMs === null
    reaction.disabled = owner.reactionMs === null
    compareViews(owner, run.referenceMs !== null)
    show(cursor)
}

function advance(now: number) {
    const frames = current().reference
    const elapsed = Math.max(0, now - previous) * Number(select('rate').value)
    previous = now
    show(Math.min(frames.length - 1, cursor + elapsed / (frames[1].ms - frames[0].ms)))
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
    const extra = experiment.value as 'rollback' | 'opponent' | ''
    scopes = extra ? ['episodes', extra] : ['first', 'episodes']
    if (!extra && includeTrajectory) scopes.push('trajectory')

    scopeSelect.replaceChildren(...scopes.map(scope => new Option(scopeNames[scope], scope)))
    scopeSelect.value = extra || (scopes.includes(previousScope) ? previousScope : 'episodes')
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
    const activeModes = experiment.value ? [mode.value as GrMode] : modes
    if (experiment.value) options.measureTraffic = true
    get('rtcOptions').hidden = !rtc || !!experiment.value
    const pending = new AbortController()
    controller = pending
    params.disabled = scenario.disabled = transport.disabled = repeat.disabled = rtcTrajectory.disabled = true
    experiment.disabled = mode.disabled = true
    compare.textContent = 'Отменить'
    result.hidden = true
    try {
        prepareScopes(!rtc || rtcTrajectory.checked)
        let count = 0
        for (const scope of scopes) {
            const label = scopeNames[scope]
            for (const key of activeModes) {
                notice.textContent = [transport.selectedOptions[0].text, label, names[key],
                    ++count + ' из ' + scopes.length * activeModes.length + '…'].join(' · ')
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
            : 'Модель сети · проездов ' + count + '. Снимки отправляются раз в 20 мс.'
        if (experiment.value) notice.textContent += ' Меняйте режим над картой для сравнения на одном кадре.'
        result.hidden = false
        position.max = String(current().reference.length - 1)
        cursor = 0
        describe()
        seek(current().referenceMs ?? 1200)
    } catch (error) {
        notice.textContent = pending.signal.aborted ? 'Сравнение остановлено.' : 'Ошибка опыта. ' + String(error)
    } finally {
        controller = undefined
        params.disabled = scenario.disabled = transport.disabled = repeat.disabled = rtcTrajectory.disabled = false
        experiment.disabled = mode.disabled = false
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
function invalidateComparison() {
    get('rtcOptions').hidden = transport.value !== 'rtc' || !!experiment.value
    pause()
    result.hidden = true
    notice.textContent = 'Настройки изменены. Нажмите «Сравнить» для нового расчёта.'
}
for (const field of [scenario, params, transport, repeat, rtcTrajectory, experiment]) {
    field.onchange = invalidateComparison
}
mode.onchange = () => {
    if (experiment.value) invalidateComparison()
    else if (!result.hidden) describe()
}
compare.onclick = startComparison
contact.onclick = () => seek(current().referenceMs)
reaction.onclick = () => seek(current().owners[driver.selectedIndex].reactionMs)
trajectory.onclick = () => seek(current().owners[driver.selectedIndex].trajectory?.startMs ?? null)
peak.onclick = () => {
    pause()
    show(overlap.indexOf(Math.max(...overlap)))
}
jump.onclick = () => seek(metrics(current().owners[driver.selectedIndex]).maxCorrectionMs)
offset.onclick = () => seek(metrics(current().owners[driver.selectedIndex]).maxContactOffsetMs)
baselinePeak.onclick = () => seek(metrics(current().owners[driver.selectedIndex], 'baseline').peakMs)
forecast.onchange = () => {
    if (actual.checked) raw.checked = true
    describe()
}
raw.onchange = smooth.onchange = actual.onchange = describe
position.oninput = () => {
    pause()
    show(position.valueAsNumber)
}
trace.onclick = event => {
    pause()
    show(Math.round(event.offsetX / trace.clientWidth * Number(position.max)))
}
scopeSelect.onchange = driver.onchange = reference.onchange = describe
play.onclick = () => {
    if (animation) return pause()
    if (cursor >= Number(position.max)) cursor = 0
    previous = performance.now()
    play.textContent = 'Пауза'
    animation = requestAnimationFrame(advance)
}
function exportRun(run: GrNetworkRun) {
    const owners = run.owners.map((owner, i) => {
        function exportView({ frames, ...metrics }: SmoothedView) {
            const poses = frames.map(({ ms, cars }) => {
                const { x, z, yaw } = cars[1 - i]
                return { ms, x, z, yaw }
            })
            return { ...metrics, poses }
        }

        const { baseline, predicted } = owner.smoothing
        return { ...owner, smoothing: { baseline: exportView(baseline), predicted: exportView(predicted) } }
    })
    return { ...run, owners }
}

get('save').onclick = () => {
    const records = scopes.flatMap(scope => runs[scope].map(exportRun))
    const blob = new Blob([JSON.stringify({ transport: transport.value, runs: records })], { type: 'application/json' })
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
    if (!result.hidden) show(cursor)
}
document.onvisibilitychange = () => {
    if (document.hidden) {
        pause()
        controller?.abort()
    }
}
window.onpagehide = () => controller?.abort()
startComparison()
