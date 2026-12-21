import { runGrChain, type GrChainRun } from './grChain'
import { measureChainView, smoothGrChain, type GrChainViewMetrics } from './grChainSmoothing'
import { grBox, grSeparation } from '../../src/multiplayer/grContact'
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
const smooth = get<HTMLInputElement>('smooth')
const raw = get<HTMLInputElement>('raw')
const smoothing = get<HTMLInputElement>('smoothing')
const jump = get<HTMLButtonElement>('jump')
const shake = get<HTMLButtonElement>('shake')
const reference = get<HTMLInputElement>('reference')
const position = get<HTMLInputElement>('position')
const play = get<HTMLButtonElement>('play')
const peak = get<HTMLButtonElement>('peak')
const track = get<HTMLCanvasElement>('track')
const trace = get<HTMLCanvasElement>('trace')
const episodes = get('episodes')
const tracePair = select('tracePair')
const depthPair = select('depthPair')
const includeGhosts = get<HTMLInputElement>('includeGhosts')
const marker = get('cursor')
const impactStep = get<HTMLInputElement>('impactStep')
const earlier = get<HTMLButtonElement>('earlier')
const later = get<HTMLButtonElement>('later')
const pairs = [[0, 1], [0, 2], [1, 2]] as const
const actionNames = { predict: 'Прогноз', apply: 'Применение', revert: 'Компенсация', adjust: 'Коррекция' }
const actions = {
    confirm: 'Решение', predict: 'Прогноз', apply: 'Отклик',
    cancel: 'Снят прогноз', match: 'Совпадение', skip: 'Пропуск', reject: 'Отклонён',
}
const format = (n: number, digits = 1) => n.toFixed(digits).replace('.', ',')
const distance = (m: number) => Math.abs(m) >= 1 ? format(m, 2) + ' м' : format(m * 100) + ' см'
const angle = (rad: number) => format(rad * 180 / Math.PI, 2) + '°'
const torque = (value: number) => format(value, 2) + ' Н·м'
const time = (ms: number) => Math.round(ms) + ' мс'
const percentage = (value: number) => value < .05 ? '<0,05%' : format(value) + '%'
const centimeters = (meters: number) => meters > 0 && meters < .00005 ? '<0,005 см' : format(meters * 100, 2) + ' см'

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
    smoothing.value = query.get('smoothing') ?? (select('variant').value === 'original' ? 'off' : 'on')
    smooth.checked = smoothing.value !== 'off'
    raw.checked = !smooth.checked
    const direction = select('cut').value
    const longCut = direction === 'long'
    return {
        delayMs: Number(select('rtt').value) / 2,
        jitterMs: Number(select('jitter').value),
        lossPercent: Number(select('loss').value),
        phaseMs: Number(phase.value),
        seed: seed.valueAsNumber,
        repeatDecisions: repeat.checked,
        cut: direction === 'none' ? undefined : {
            owner: 1, fromMs: longCut ? 0 : 750, toMs: longCut ? 1600 : 1150,
            direction: longCut ? 'both' : direction as 'up' | 'down' | 'both',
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
        ['Трафик', ...owners.map((_, i) => {
            const peer = run.stats.traffic?.peers[i]
            return peer ? format((peer.upstream + peer.downstream) / 1000) + ' кБ' : '—'
        })],
        ['С призраками', ...owners.map(owner => time(owner.ghostMs))],
        ['Дубли решений', ...owners.map(owner => String(owner.duplicates))],
        ['Расчёт такта, P95', ...owners.map(owner => format(owner.p95CostMs, 2) + ' мс')],
        ['Расчёт такта, пик', ...owners.map(owner => format(owner.maxCostMs, 2) + ' мс')],
    ], driver.selectedIndex + 1)
}

type RecordView = {
    label: string
    frames: GrChainRun['frames']
    flags?: boolean[][]
    driver?: number
}

function projectedSize(box: ReturnType<typeof grBox>, normal: ReturnType<typeof grSeparation>['normal']) {
    const along = Math.abs(box.back.dot(normal))
    const axis = along > 1 - 1e-10 ? 'длины' : along < 1e-10 ? 'ширины' : 'проекции'
    return { axis, meters: 2 * box.radius(normal) }
}

function measureDepths(record: RecordView, pairIndex: number, stepMs: number) {
    const [a, b] = pairs[pairIndex]
    const depths: number[] = []
    const sizes: ReturnType<typeof projectedSize>[][] = []
    const visible: number[] = []
    const excludeGhosts = !includeGhosts.checked
    let duration = 0
    let peak = 0
    let separated: number | undefined
    const third = 3000 / stepMs
    for (const [step, frame] of record.frames.entries()) {
        const first = frame.cars[a]
        const second = frame.cars[b]
        const { depth, normal } = grSeparation(first, second)
        depths.push(depth)
        if (depth > 0) sizes[step] = [
            projectedSize(grBox(first), normal),
            projectedSize(grBox(second), normal),
        ]
        const excluded = excludeGhosts && record.flags?.[step][pairIndex]
        visible.push(excluded ? 0 : Math.max(0, depth))
        if (visible[step] > visible[peak]) peak = step
        if (visible[step] > 0 && step) duration += stepMs
        if (step > third && visible[third] > 0 && depth <= 0 && separated === undefined) separated = step
    }

    function describe(step: number) {
        const ghost = record.flags?.[step][pairIndex]
        if (ghost && excludeGhosts) return 'Исключено *'
        const mark = ghost ? ' *' : ''
        const depth = depths[step]
        if (depth <= 0) return 'Зазор ' + centimeters(-depth) + mark
        const [first, second] = sizes[step]
        const share = (size: typeof first) => percentage(depth * 100 / size.meters) + ' ' + size.axis
        const percent = first.axis === second.axis && Math.abs(first.meters - second.meters) < 1e-8
            ? share(first)
            : 'ABC'[a] + ' ' + share(first) + ' / ' + 'ABC'[b] + ' ' + share(second)
        return percent + ' · ' + centimeters(depth) + mark
    }

    function exportDepths() {
        function sample(step: number) {
            const depthM = depths[step]
            const projectionsM = sizes[step]?.map(size => size.meters)
            return {
                ms: record.frames[step].ms, depthM, projectionsM,
                percentages: projectionsM?.map(size => 100 * depthM / size),
                ghost: record.flags?.[step][pairIndex] ?? false,
            }
        }
        return {
            source: record.label, peak: visible[peak] ? sample(peak) : null, durationMs: duration,
            at3s: sample(third), at10s: sample(visible.length - 1),
            separatedMs: separated === undefined ? null : separated * stepMs, visibleM: visible,
        }
    }

    return { record, visible, peak, duration, separated, describe, exportDepths }
}

type DepthReport = ReturnType<typeof measureDepths>
type OpenFrame = (record: RecordView, ms: number) => void

function frameButton(label: string, open: () => void) {
    const button = document.createElement('button')
    button.textContent = label
    button.onclick = open
    return button
}

function showDepths(reports: DepthReport[], stepMs: number, open: OpenFrame) {
    const rows = reports.map(({ record, visible, peak, duration, separated, describe }) => {
        const row = document.createElement('tr')
        row.insertCell().textContent = record.label
        function addFrame(step: number, label: string) {
            const cell = row.insertCell()
            cell.append(frameButton(label, () => open(record, step * stepMs)))
            return cell
        }

        if (visible[peak]) {
            const caption = document.createElement('span')
            caption.textContent = time(peak * stepMs)
            addFrame(peak, describe(peak)).append(caption)
        } else {
            row.insertCell().textContent = 'Нет'
        }
        row.insertCell().textContent = time(duration)
        addFrame(3000 / stepMs, describe(3000 / stepMs))
        if (separated !== undefined) addFrame(separated, time(separated * stepMs))
        else row.insertCell().textContent = visible[3000 / stepMs] ? 'Не разошлись' : '—'
        addFrame(visible.length - 1, describe(visible.length - 1))
        return row
    })
    get('depths').replaceChildren(...rows)
}

function showRecovery(records: RecordView[], stepMs: number, open: OpenFrame) {
    const rows = pairs.map(([a, b], pairIndex) => {
        const row = document.createElement('tr')
        row.insertCell().textContent = 'ABC'[a] + '–' + 'ABC'[b]
        for (const record of records) {
            const flags = record.flags!
            const cell = row.insertCell()
            let start: number | undefined
            for (let step = 0; step < flags.length; step++) {
                const blocked = flags[step][pairIndex]
                if (blocked && start === undefined) start = step * stepMs
                if (start === undefined || (blocked && step < flags.length - 1)) continue
                const ms = step * stepMs
                const text = start + '–' + (blocked ? 'до конца' : ms)
                cell.append(frameButton(text, () => {
                    tracePair.selectedIndex = pairIndex
                    open(record, ms)
                }))
                start = undefined
            }
            if (!cell.childElementCount) cell.textContent = 'Без отключений'
        }
        return row
    })
    get('recovery').replaceChildren(...rows)
}

function showImpact(run: GrChainRun, stepMs: number, seek: (ms: number) => void) {
    impactStep.valueAsNumber = stepMs
    const host = run.events.filter(event => event.stepMs === stepMs)
    const details = host.map(event => event.pair + ' · ' + format(event.impulse, 2) + ' Н·с в ' + time(event.ms))
    get('decision').textContent = 'Хост · шаг ' + time(stepMs) + ' · ' +
        (details.length ? details.join(' / ') : 'решения о контакте нет')
    const rows: HTMLTableRowElement[] = []
    for (const [index, owner] of run.owners.entries()) {
        const events = owner.events.filter(event => event.stepMs === stepMs)
        const changes = owner.actions.filter(action => action.stepMs === stepMs)
        const batches = new Map<number, typeof changes>()
        for (const item of [...events, ...changes]) batches.set(item.ms, [])
        for (const action of owner.actions) batches.get(action.ms)?.push(action)
        if (!batches.size) {
            const row = document.createElement('tr')
            row.insertCell().textContent = 'ABC'[index]
            const empty = row.insertCell()
            empty.colSpan = 5
            empty.textContent = 'Нет событий и воздействий для этого шага'
            rows.push(row)
        }
        for (const [ms, batch] of [...batches].sort(([a], [b]) => a - b)) {
            const row = document.createElement('tr')
            row.insertCell().textContent = 'ABC'[index]
            row.insertCell().append(frameButton(time(ms), () => seek(ms)))
            const names = events.filter(event => event.ms === ms).map(event => event.pair + ' · ' + actions[event.kind])
            const sum = { vx: 0, vz: 0, spin: 0, x: 0, z: 0 }
            for (const action of batch) {
                names.push(action.pairs.join('+') + ' · ' + actionNames[action.kind] + ' (' + action.stepMs + ')')
                sum.vx += action.vx
                sum.vz += action.vz
                sum.spin += action.spin
                sum.x += action.x
                sum.z += action.z
            }
            row.insertCell().textContent = names.join(', ')
            row.insertCell().textContent = format(sum.vx, 4) + ' / ' + format(sum.vz, 4)
            row.insertCell().textContent = format(sum.spin, 4)
            row.insertCell().textContent = format(sum.x * 100, 3) + ' / ' + format(sum.z * 100, 3)
            rows.push(row)
        }
    }
    get('effects').replaceChildren(...rows)
}

type ViewPeak = GrChainViewMetrics['jump']
type Filter = 'raw' | 'smooth'

function prepareDriverViews(run: GrChainRun) {
    return run.owners.map((owner, index) => {
        const filtered = smoothGrChain(owner, index)
        const metrics = {
            raw: measureChainView(owner, index, owner.frames, run.frames),
            smooth: measureChainView(owner, index, filtered.frames, run.frames),
        }
        return { filtered, metrics, resets: new Set(filtered.resetSteps) }
    })
}

type DriverViews = ReturnType<typeof prepareDriverViews>

function showMotion(metrics: DriverViews[number]['metrics'],
    filter: Filter,
    open: (filter: Filter, peak: ViewPeak) => void) {

    const body = get<HTMLTableSectionElement>('motion')
    body.replaceChildren()
    get('motionTitle').textContent = 'Соперники на экране ' + driver.value
    function row(label: string, key: keyof GrChainViewMetrics) {
        const line = body.insertRow()
        line.insertCell().textContent = label
        for (const mode of ['raw', 'smooth'] as const) {
            const cell = line.insertCell()
            cell.classList.toggle('active', mode === filter)
            const point = metrics[mode][key]
            if (typeof point === 'number') {
                cell.textContent = String(point)
            } else if (point.m === 0) {
                cell.textContent = '0 см'
            } else {
                const caption = document.createElement('span')
                caption.textContent = 'ABC'[point.car] + ' · ' + time(point.ms)
                cell.append(frameButton(centimeters(point.m), () => open(mode, point)), caption)
            }
        }
    }
    row('Скачок, пик', 'jump')
    if (metrics.raw.ghostJump.m || metrics.smooth.ghostJump.m) {
        row('При допуске', 'activeJump')
        row('С призраком', 'ghostJump')
    }
    row('Скачков > 10 см', 'jumpsOver10Cm')
    row('Рывок, пик', 'shake')
    row('Сдвиг, пик', 'offset')
    row('Ошибка, пик', 'ownerError')
    jump.disabled = !metrics[filter].jump.m
    jump.onclick = () => open(filter, metrics[filter].jump)
    shake.disabled = !metrics[filter].shake.m
    shake.onclick = () => open(filter, metrics[filter].shake)
}

function exportPresentation(views: DriverViews,
    reports: DepthReport[],
    filter: Filter,
    ms: number) {

    const observers = views.map(({ filtered, metrics }, index) => {
        const { frames, ...smoothing } = filtered
        const rivals = frames[0].cars.flatMap((_, car) => {
            if (car === index) return []
            return [{
                car,
                poses: frames.map(frame => {
                    const { x, z, yaw } = frame.cars[car]
                    return { x, z, yaw }
                }),
            }]
        })
        return { index, metrics, smoothing, rivals }
    })
    return {
        filter, ms, view: view.value, driver: driver.value, observers,
        pair: tracePair.value, includeGhosts: includeGhosts.checked,
        depths: reports.map(report => report.exportDepths()),
    }
}

function exportChain(run: GrChainRun, presentation: ReturnType<typeof exportPresentation>) {
    function framesBlob(frames: GrChainRun['frames']) {
        const parts: BlobPart[] = ['[']
        const batch = 256
        for (let i = 0; i < frames.length; i += batch) {
            if (i) parts.push(',')
            const json = JSON.stringify(frames.slice(i, i + batch))
            parts.push(new Blob([json.slice(1, -1)]))
        }
        parts.push(']')
        return new Blob(parts)
    }

    function objectBlob(fields: Record<string, unknown>) {
        const parts: BlobPart[] = ['{']
        for (const [key, value] of Object.entries(fields)) {
            if (value === undefined) continue
            if (parts.length > 1) parts.push(',')
            parts.push(JSON.stringify(key), ':', value instanceof Blob ? value : JSON.stringify(value))
        }
        parts.push('}')
        return new Blob(parts, { type: 'application/json' })
    }

    const owners: BlobPart[] = ['[']
    for (const owner of run.owners) {
        if (owners.length > 1) owners.push(',')
        owners.push(objectBlob({
            ...owner, frames: framesBlob(owner.frames), snapshotAgeMs: owner.snapshotAgeMs.map(ages => Array.from(ages)),
        }))
    }
    owners.push(']')
    return objectBlob({
        ...run, owners: new Blob(owners), reference: framesBlob(run.reference),
        frames: framesBlob(run.frames), presentation,
    })
}

function startPlayback(run: GrChainRun) {
    const last = run.frames.length - 1
    const stepMs = run.frames[1].ms - run.frames[0].ms
    const eventButtons = new Map<number, HTMLButtonElement[]>()
    const actual: RecordView = { label: 'Владельцы', frames: run.frames, flags: run.pairGhostFlags }
    const local: RecordView = { label: 'Эталон', frames: run.reference }
    const views = prepareDriverViews(run)
    let filter: Filter = smooth.checked ? 'smooth' : 'raw'
    function driverRecords(mode: Filter): RecordView[] {
        return run.owners.map((owner, driver) => ({
            label: 'Вид ' + 'ABC'[driver],
            frames: mode === 'smooth' ? views[driver].filtered.frames : owner.frames,
            flags: owner.pairGhostFlags, driver,
        }))
    }
    const drivers = { raw: driverRecords('raw'), smooth: driverRecords('smooth') }
    const cache = new Map<RecordView, DepthReport>()
    let records = [actual, ...drivers[filter], local]
    const details = get<HTMLTableSectionElement>('detail')
    for (const label of ['Положение X', 'Положение Z', 'Курс', 'Момент']) {
        const row = details.insertRow()
        row.insertCell().textContent = label
        row.insertCell()
        row.insertCell()
    }
    let reports: DepthReport[]
    let chart: DepthReport
    const query = new URLSearchParams(location.search)
    const observer = query.get('driver')
    if (observer && /^[ABC]$/.test(observer)) driver.value = observer
    const initialPair = pairs.findIndex(([a, b]) => 'ABC'[a] + 'ABC'[b] === query.get('pair'))
    if (initialPair >= 0) tracePair.selectedIndex = initialPair
    const initialMs = Number(query.get('ms') ?? 3000)
    let cursor = initialMs >= 0 && initialMs <= run.frames[last].ms ? Math.round(initialMs / stepMs) : 3000 / stepMs
    let previous = 0
    let animation = 0
    let previousDetailStep = -1
    let previousDetailDriver = -1

    function trailStart(index: number) {
        const interval = 500 / stepMs
        return Math.max(0, Math.floor(index / interval) * interval - 2000 / stepMs)
    }

    function sceneWindow(from: number) {
        const to = from + 2600 / stepMs
        return { from, records: records.map(record => record.frames.slice(from, to)) }
    }

    let scene = sceneWindow(trailStart(cursor))

    const appearance = drivers.raw.map(() => ({ opacity: 1, trailStart: 0 }))
    function ghostAppearance(image: DriverViews[number], step: number, from: number) {
        if (!image.filtered.ghostFades.length) return
        for (const style of appearance) {
            style.opacity = 1
            style.trailStart = 0
        }
        for (const fade of image.filtered.ghostFades) {
            if (step < fade.firstStep) continue
            const style = appearance[fade.car]
            style.opacity = fade.opacity[step - fade.firstStep] ?? 1
            if (fade.returnStep !== undefined && step >= fade.returnStep) {
                style.trailStart = Math.max(0, fade.returnStep - from)
            }
        }
        return appearance
    }

    function pause() {
        cancelAnimationFrame(animation)
        animation = 0
        play.textContent = 'Старт'
    }

    function show(index: number) {
        const i = driver.selectedIndex
        const owner = run.owners[i]
        const step = Math.floor(index)
        const ghosts = view.value === 'driver' ? owner.ghostFlags[step] : undefined
        const from = trailStart(step)
        if (scene.from !== from) scene = sceneWindow(from)
        const overlay = reference.checked && !reference.disabled ? scene.records.at(-1) : undefined
        const hold = view.value === 'driver' && views[i].resets.has(step + 1)
        const display = ghosts && filter === 'smooth' ? ghostAppearance(views[i], step, from) : undefined
        const frame = drawScene(track, scene.records[records.indexOf(chart.record)], (hold ? step : index) - scene.from,
            overlay, ghosts, scene.records[0], undefined, display)
        marker.style.left = Math.min(100, 100 * index / last) + '%'
        eventButtons.get(Math.floor(cursor))?.forEach(button => button.classList.remove('current'))
        eventButtons.get(step)?.forEach(button => button.classList.add('current'))
        cursor = index
        position.valueAsNumber = step
        get('time').textContent = time(frame.ms)
        get('status').textContent = frame.cars.map((car, j) => {
            const opacity = display?.[j]?.opacity ?? 1
            if (!opacity) return 'ABC'[j] + ' · скрыта · данным ' + time(owner.snapshotAgeMs[j][step])
            const visibility = opacity < 1 ? ' ' + format(opacity * 100, 0) + '%' : ''
            return 'ABC'[j] + ' · ' + format(car.speed * 3.6) + ' км/ч' + (ghosts?.[j] ? ' · призрак' + visibility : '')
        }).join('  /  ')
        const pairName = tracePair.value
        const blocked = chart.record.flags?.[step][tracePair.selectedIndex]
        get('traceCaption').textContent = chart.record.label + ' · ' + chart.describe(step) +
            (blocked ? ' · контакт отключён' : '')
        get('physical').textContent = pairName + ' по владельцам · ' + reports[0].describe(step) +
            ' / У ' + driver.value + ' · ' + reports[i + 1].describe(step)
        get('frameTitle').textContent = 'Водитель ' + driver.value + ' · ' + time(run.frames[step].ms)
        if (step !== previousDetailStep || i !== previousDetailDriver) {
            const cars = [run.frames[step].cars[i], run.reference[step].cars[i]]
            cars.forEach((car, column) => {
                const values = [distance(car.x), distance(car.z), angle(car.yaw), torque(car.torqueNm)]
                values.forEach((value, row) => {
                    const cell = details.rows[row].cells[column + 1]
                    if (cell.textContent !== value) cell.textContent = value
                })
            })
            previousDetailStep = step
            previousDetailDriver = i
        }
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

    function showEvents(start = 0) {
        const owner = run.owners[driver.selectedIndex]
        source.options[0].text = 'Водитель ' + driver.value
        const events = source.value === 'host' ? run.events : owner.events
        const filtered = events.filter(event =>
            (!startsOnly.checked || event.started) && (!pair.value || event.pair === pair.value))
        const pageSize = 80
        const end = Math.min(start + pageSize, filtered.length)
        const range = filtered.length > pageSize ? ' · ' + (start + 1) + '–' + end : ''
        get('summary').textContent = 'Событий ' + filtered.length + ' из ' + events.length + range +
            '. У ' + driver.value + ' отброшено дублей ' + owner.duplicates + '.'
        get('eventPages').hidden = filtered.length <= pageSize
        earlier.disabled = !start
        later.disabled = end === filtered.length
        earlier.onclick = () => showEvents(start - pageSize)
        later.onclick = () => showEvents(end)
        eventButtons.clear()
        episodes.replaceChildren(...filtered.slice(start, end).map(event => {
            const button = document.createElement('button')
            const step = Math.round(event.ms / stepMs)
            const buttons = eventButtons.get(step) ?? []
            buttons.push(button)
            eventButtons.set(step, buttons)
            button.classList.toggle('current', step === Math.floor(cursor))
            button.innerHTML = [event.ms, event.stepMs, event.pair, actions[event.kind], format(event.impulse)]
                .map(value => '<span>' + value + '</span>').join('')
            button.onclick = () => {
                seek(event.ms)
                showImpact(run, event.stepMs, seek)
            }
            return button
        }))
        if (!filtered.length) episodes.textContent = 'Нет событий с такими фильтрами.'
        episodes.scrollTop = 0
    }

    function changeView() {
        const index = view.value === 'actual' ? 0 : view.value === 'local' ? records.length - 1 : driver.selectedIndex + 1
        chart = reports[index]
        for (const [i, row] of Array.from(get('depths').children).entries()) row.classList.toggle('selected', i === index)
        reference.disabled = chart.record === local
        const depth = chart.visible[chart.peak]
        peak.disabled = !depth
        peak.onclick = () => seek(chart.peak * stepMs)
        drawTrace(trace, chart.visible, 0, Math.max(.0001, depth), colors[driver.selectedIndex])
        show(cursor)
    }

    function showFades() {
        const fades = views[driver.selectedIndex].filtered.ghostFades
        get('fadeNote').hidden = !fades.length
        get('fades').replaceChildren(...fades.flatMap(({ car, firstStep, hiddenStep, returnStep, opacity }) => {
            function jumpTo(label: string, step: number) {
                const ms = step * stepMs
                return frameButton('ABC'[car] + ' · ' + label + ' · ' + time(ms), () => switchImage('smooth', { car, ms }))
            }
            const buttons = [jumpTo('затухание', firstStep)]
            if (hiddenStep !== undefined) buttons.push(jumpTo('скрыта', hiddenStep))
            if (returnStep !== undefined) buttons.push(jumpTo('возврат', returnStep))
            const end = firstStep + opacity.length
            if (end <= last && end !== returnStep) buttons.push(jumpTo('видна', end))
            return buttons
        }))
    }

    function openFrame(record: RecordView, ms: number) {
        pause()
        cursor = ms / stepMs
        view.value = record === actual ? 'actual' : record === local ? 'local' : 'driver'
        if (record.driver !== undefined && driver.selectedIndex !== record.driver) {
            driver.selectedIndex = record.driver
            showMetrics(run)
            showEvents()
            showFades()
            showMotion(views[driver.selectedIndex].metrics, filter, switchImage)
        }
        if (tracePair.selectedIndex !== depthPair.selectedIndex) measurePair()
        else changeView()
        track.scrollIntoView({ block: 'center' })
    }

    function changeDriver() {
        showMetrics(run)
        showEvents()
        showFades()
        showMotion(views[driver.selectedIndex].metrics, filter, switchImage)
        changeView()
    }

    function switchImage(mode: Filter, point?: Pick<ViewPeak, 'car' | 'ms'>) {
        pause()
        view.value = 'driver'
        if (point) {
            cursor = point.ms / stepMs
            const observer = driver.selectedIndex
            tracePair.selectedIndex = pairs.findIndex(([a, b]) =>
                a === observer && b === point.car || a === point.car && b === observer)
        }
        if (mode !== filter) {
            filter = mode
            smooth.checked = filter === 'smooth'
            raw.checked = !smooth.checked
            smoothing.value = smooth.checked ? 'on' : 'off'
            const url = new URL(location.href)
            url.searchParams.set('smoothing', smoothing.value)
            history.replaceState(history.state, '', url)
            records = [actual, ...drivers[filter], local]
            scene = sceneWindow(trailStart(cursor))
            showMotion(views[driver.selectedIndex].metrics, filter, switchImage)
        }
        if (tracePair.selectedIndex !== depthPair.selectedIndex) measurePair()
        else showPair()
        if (point) track.scrollIntoView({ block: 'center' })
    }

    function showPair() {
        depthPair.selectedIndex = tracePair.selectedIndex
        reports = records.map(record => {
            const stored = cache.get(record)
            if (stored) return stored
            const report = measureDepths(record, tracePair.selectedIndex, stepMs)
            cache.set(record, report)
            return report
        })
        get('depthMode').textContent = smooth.checked ? 'Виды со сглаживанием' : 'Виды без сглаживания'
        showDepths(reports, stepMs, openFrame)
        changeView()
    }

    function measurePair() {
        cache.clear()
        showPair()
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
        '. Отброшено снимков и копий решений ' + stats.dropped + ', повторных отправок событий ' + stats.retries + '.'
    get('stats').textContent = 'Прозрачные машины — призраки. Переключайте водителя на одном кадре для сравнения.'
    position.max = String(last)
    get('rewind').onclick = () => seek(cursor * stepMs - 500)
    get('three').onclick = () => seek(3000)
    get('end').onclick = () => seek(10000)
    get('impact').onclick = () => {
        if (!impactStep.reportValidity()) return
        seek(impactStep.valueAsNumber)
        showImpact(run, impactStep.valueAsNumber, seek)
    }
    position.oninput = () => seek(position.valueAsNumber * stepMs)
    trace.onclick = event => seek(event.offsetX / trace.clientWidth * last * stepMs)
    driver.onchange = changeDriver
    smooth.onclick = () => switchImage('smooth')
    raw.onclick = () => switchImage('raw')
    tracePair.onchange = includeGhosts.onchange = measurePair
    depthPair.onchange = () => {
        tracePair.selectedIndex = depthPair.selectedIndex
        measurePair()
    }
    view.onchange = changeView
    reference.onchange = () => show(cursor)
    source.onchange = pair.onchange = startsOnly.onchange = () => showEvents()
    play.onclick = () => {
        if (animation) return pause()
        if (cursor >= last) seek(0)
        previous = performance.now()
        play.textContent = 'Пауза'
        animation = requestAnimationFrame(advance)
    }
    get('save').onclick = () => {
        pause()
        const link = document.createElement('a')
        const presentation = exportPresentation(views, reports, filter, cursor * stepMs)
        link.href = URL.createObjectURL(exportChain(run, presentation))
        link.download = 'gr86-chain-' + run.variant + '-' + run.mode + '-' + filter + '-' + run.options.seed + '.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
    window.onresize = () => {
        if (!result.hidden) changeView()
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
    notice.textContent = 'Модель сети · 10 с. Переключение сглаживания ставит запись на паузу и меняет только изображение соперников.'
    showRecovery([actual, ...drivers.raw], stepMs, openFrame)
    showImpact(run, impactStep.valueAsNumber, seek)
    showEvents()
    showFades()
    showMetrics(run)
    showMotion(views[driver.selectedIndex].metrics, filter, switchImage)
    measurePair()
}

try {
    const settings = readSettings()
    const variant = select('variant').value === 'original' ? 'original' : 'revised'
    startPlayback(runGrChain(settings, select('mode').value as GrMode, 10000, variant))
} catch (error) {
    result.hidden = true
    notice.textContent = 'Ошибка опыта. ' + String(error)
}
