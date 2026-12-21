import { runGrChain, type GrChainRun } from './grChain'
import { grGap } from './grContact'
import type { GrLinkOptions } from './grLink'
import type { GrMode } from './grNetwork'
import { colors, drawScene, drawTrace } from './grView'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const select = (id: string) => get<HTMLSelectElement>(id)
const form = get<HTMLFormElement>('settings')
const seed = get<HTMLInputElement>('seed')
const repeat = get<HTMLInputElement>('repeat')
const phase = select('phase')
const notice = get('notice')
const result = get('result')
const driver = select('driver')
const source = select('source')
const pair = select('pair')
const startsOnly = get<HTMLInputElement>('startsOnly')
const view = select('view')
const reference = get<HTMLInputElement>('reference')
const position = get<HTMLInputElement>('position')
const play = get<HTMLButtonElement>('play')
const peak = get<HTMLButtonElement>('peak')
const track = get<HTMLCanvasElement>('track')
const trace = get<HTMLCanvasElement>('trace')
const episodes = get('episodes')
const actions = {
    confirm: 'Решение', predict: 'Прогноз', apply: 'Отклик',
    cancel: 'Снят прогноз', match: 'Совпадение', skip: 'Пропуск',
}
const format = (n: number, digits = 1) => n.toFixed(digits).replace('.', ',')
const distance = (m: number) => Math.abs(m) >= 1 ? format(m, 2) + ' м' : format(m * 100) + ' см'
const angle = (rad: number) => format(rad * 180 / Math.PI, 2) + '°'
const torque = (value: number) => format(value, 2) + ' Н·м'
const time = (ms: number) => Math.round(ms) + ' мс'

function readSettings(): GrLinkOptions {
    for (let ms = 0; ms < 20; ms += 2) phase.add(new Option(String(ms)))
    phase.value = '12'
    const query = new URLSearchParams(location.search)
    for (const field of form.querySelectorAll('select')) {
        const value = query.get(field.name)
        if (value && Array.from(field.options).some(option => option.value === value)) field.value = value
    }
    seed.value = query.get('seed') ?? '1'
    if (!seed.validity.valid) seed.value = '1'
    repeat.checked = query.get('repeat') === 'on'
    const direction = select('cut').value
    return {
        delayMs: Number(select('rtt').value) / 2,
        jitterMs: Number(select('jitter').value),
        lossPercent: Number(select('loss').value),
        phaseMs: Number(phase.value),
        seed: seed.valueAsNumber,
        repeatDecisions: repeat.checked,
        cut: direction === 'none' ? undefined : {
            owner: 1, fromMs: 750, toMs: 1150, direction: direction as 'up' | 'down' | 'both',
        },
    }
}

function showRows(id: string, rows: string[][], column?: number) {
    get(id).innerHTML = rows.map(row => '<tr>' + row.map((value, i) =>
        '<td' + (i === column ? ' class="active"' : '') + '>' + value + '</td>').join('') + '</tr>').join('')
}

function showMetrics(run: GrChainRun) {
    const owners = run.owners
    showRows('errors', [
        ['Позиция в конце', ...owners.map(owner => distance(owner.finalErrorM))],
        ['Позиция, пик', ...owners.map(owner => distance(owner.maxErrorM))],
        ['Курс, пик', ...owners.map(owner => angle(owner.maxYawErrorRad))],
        ['Момент, пик', ...owners.map(owner => torque(owner.maxTorqueErrorNm))],
        ['Перекрытие, пик', ...owners.map(owner => distance(owner.maxOverlapM))],
        ['Время перекрытия', ...owners.map(owner => time(owner.overlapMs))],
        ['С призраками', ...owners.map(owner => time(owner.ghostMs))],
        ['Дубли решений', ...owners.map(owner => String(owner.duplicates))],
        ['Расчёт такта, P95', ...owners.map(owner => format(owner.p95CostMs, 2) + ' мс')],
        ['Расчёт такта, пик', ...owners.map(owner => format(owner.maxCostMs, 2) + ' мс')],
    ], driver.selectedIndex + 1)
}

function startPlayback(run: GrChainRun) {
    const last = run.frames.length - 1
    const stepMs = run.frames[1].ms - run.frames[0].ms
    const eventButtons = new Map<number, HTMLButtonElement[]>()
    let cursor = run.reference.findIndex(frame => frame.contacts.length)
    if (cursor < 0) cursor = 0
    let previous = 0
    let animation = 0

    function pause() {
        cancelAnimationFrame(animation)
        animation = 0
        play.textContent = 'Старт'
    }

    function show(index: number) {
        const i = driver.selectedIndex
        const owner = run.owners[i]
        const step = Math.floor(index)
        const local = view.value === 'local'
        const frames = local ? run.reference : view.value === 'actual' ? run.frames : owner.frames
        const ghosts = view.value === 'driver' ? owner.ghostFlags[step] : undefined
        reference.disabled = local
        const frame = drawScene(track, frames, index, reference.checked && !local ? run.reference : undefined,
            ghosts, run.frames)
        drawTrace(trace, owner.overlapM, index, Math.max(.001, owner.maxOverlapM), colors[i])
        eventButtons.get(Math.floor(cursor))?.forEach(button => button.classList.remove('current'))
        eventButtons.get(step)?.forEach(button => button.classList.add('current'))
        cursor = index
        position.valueAsNumber = step
        get('time').textContent = time(frame.ms)
        get('status').textContent = frame.cars.map((car, j) =>
            'ABC'[j] + ' · ' + format(car.speed * 3.6) + ' км/ч' + (ghosts?.[j] ? ' · призрак' : '')).join('  /  ')
        get('physical').textContent = [0, 1].map(a => {
            const gap = grGap(frame.cars[a], frame.cars[a + 1])
            const disabled = ghosts?.[a] || ghosts?.[a + 1] ? ' (контакт отключён)' : ''
            return ['A–B', 'B–C'][a] + (gap < 0 ? ' перекрытие ' : ' зазор ') + distance(Math.abs(gap)) + disabled
        }).join(' · ')
        get('traceCaption').textContent = 'Перекрытие у ' + driver.value + ' без призраков · ' +
            distance(owner.overlapM[step]) + ' · пик ' + distance(owner.maxOverlapM)
        get('frameTitle').textContent = 'Водитель ' + driver.value + ' · ' + time(run.frames[step].ms)
        const cars = [run.frames[step].cars[i], run.reference[step].cars[i]]
        showRows('detail', [
            ['Положение X', ...cars.map(car => distance(car.x))],
            ['Положение Z', ...cars.map(car => distance(car.z))],
            ['Курс', ...cars.map(car => angle(car.yaw))],
            ['Момент', ...cars.map(car => torque(car.torqueNm))],
        ])
    }

    function seek(ms: number) {
        pause()
        show(Math.min(last, Math.max(0, Math.round(ms / stepMs))))
    }

    function advance(now: number) {
        const elapsed = Math.max(0, now - previous) * Number(select('rate').value)
        previous = now
        show(Math.min(last, cursor + elapsed / stepMs))
        if (cursor >= last) pause()
        else animation = requestAnimationFrame(advance)
    }

    function showEvents() {
        const owner = run.owners[driver.selectedIndex]
        source.options[0].text = 'Водитель ' + driver.value
        const events = source.value === 'host' ? run.events : owner.events
        const filtered = events.filter(event =>
            (!startsOnly.checked || event.started) && (!pair.value || event.pair === pair.value))
        get('summary').textContent = 'Событий ' + filtered.length + ' из ' + events.length +
            '. У ' + driver.value + ' отброшено дублей ' + owner.duplicates + '.'
        eventButtons.clear()
        episodes.replaceChildren(...filtered.map(event => {
            const button = document.createElement('button')
            const step = Math.round(event.ms / stepMs)
            const buttons = eventButtons.get(step) ?? []
            buttons.push(button)
            eventButtons.set(step, buttons)
            button.classList.toggle('current', step === Math.floor(cursor))
            button.innerHTML = [event.ms, event.stepMs, event.pair, actions[event.kind], format(event.impulse)]
                .map(value => '<span>' + value + '</span>').join('')
            button.onclick = () => seek(event.ms)
            return button
        }))
        if (!filtered.length) episodes.textContent = 'Нет событий с такими фильтрами.'
        episodes.scrollTop = 0
    }

    function changeDriver() {
        const owner = run.owners[driver.selectedIndex]
        peak.disabled = owner.maxOverlapM === 0
        peak.onclick = () => seek(owner.peakMs)
        showMetrics(run)
        showEvents()
        show(cursor)
    }

    const starts = run.reference.flatMap(frame => frame.contacts.filter(contact => contact.started).map(contact => {
        const button = document.createElement('button')
        button.textContent = 'ABC'[contact.a] + '–' + 'ABC'[contact.b] + ' · ' + time(frame.ms)
        button.onclick = () => seek(frame.ms)
        return button
    }))
    get('starts').replaceChildren(...starts)
    const stats = run.stats
    get('network').textContent = 'Пакетов отправлено ' + stats.sent + ', получено ' + stats.received +
        '. Отброшено снимков ' + stats.dropped + ', повторных отправок событий ' + stats.retries + '.'
    get('stats').textContent = 'Прозрачные машины — призраки. Переключайте водителя на одном кадре для сравнения.'
    position.max = String(last)
    position.oninput = () => seek(position.valueAsNumber * stepMs)
    trace.onclick = event => seek(event.offsetX / trace.clientWidth * last * stepMs)
    driver.onchange = changeDriver
    view.onchange = reference.onchange = () => show(cursor)
    source.onchange = pair.onchange = startsOnly.onchange = showEvents
    play.onclick = () => {
        if (animation) return pause()
        if (cursor >= last) seek(0)
        previous = performance.now()
        play.textContent = 'Пауза'
        animation = requestAnimationFrame(advance)
    }
    get('save').onclick = () => {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(run)], { type: 'application/json' }))
        link.download = 'gr86-chain-' + run.mode + '-' + run.options.seed + '.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
    window.onresize = () => {
        if (!result.hidden) show(cursor)
    }
    document.onvisibilitychange = () => {
        if (document.hidden) pause()
    }
    form.onchange = () => {
        pause()
        result.hidden = true
        notice.textContent = 'Настройки изменены. Нажмите «Запустить» для нового расчёта.'
    }
    result.hidden = false
    notice.textContent = 'Модель сети · A догоняет B, после удара B догоняет C. Запись длится 3 секунды.'
    changeDriver()
}

try {
    const settings = readSettings()
    startPlayback(runGrChain(settings, select('mode').value as GrMode))
} catch (error) {
    result.hidden = true
    notice.textContent = 'Ошибка опыта. ' + String(error)
}
