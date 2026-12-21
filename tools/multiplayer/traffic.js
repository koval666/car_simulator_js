import { compareLoad } from './load.js'
import { compareRecovery } from './loadRecovery.js'

const settings = document.querySelector('#settings')
const recovery = document.querySelector('#recovery')
const count = document.querySelector('#count')
const duration = document.querySelector('#duration')
const scenario = document.querySelector('#scenario')
const fault = document.querySelector('#fault')
const stop = document.querySelector('#stop')
const status = document.querySelector('#status')
const progress = document.querySelector('progress')
const results = document.querySelector('#results')
const download = document.querySelector('#download')
const modes = { uniform: 'Равномерная', adaptive: 'Адаптивная' }
const roles = { host: 'Хост', reserve: 'Резервы', client: 'Клиенты' }
const series = [
    ['approach', 'clean'],
    ['dense', 'clean'],
    ['approach', 'loss'],
    ['approach', 'congested']
]

for (let size = 16; size >= 5; size--) count.add(new Option(String(size)))
document.querySelector('#start').onclick = () => run(signal => runLoad([[scenario.value, fault.value]], signal))
document.querySelector('#batch').onclick = () => run(signal => runLoad(series, signal))
recovery.onclick = () => run(runRecovery)

function describe(path, channel) {
    const pathLabel = scenario.querySelector(`option[value="${path}"]`).text
    const channelLabel = fault.querySelector(`option[value="${channel}"]`).text
    return `${pathLabel} · ${channelLabel}`
}

function setDownload(reports) {
    if (download.href) URL.revokeObjectURL(download.href)
    download.hidden = !reports.length
    if (!reports.length) {
        download.removeAttribute('href')
        return
    }

    const file = new Blob([JSON.stringify(reports, null, 2)], { type: 'application/json' })
    download.href = URL.createObjectURL(file)
}

async function run(experiment) {
    const controller = new AbortController()
    settings.disabled = true
    recovery.disabled = true
    stop.hidden = false
    stop.onclick = () => controller.abort()
    progress.hidden = false
    progress.value = 0
    results.replaceChildren()
    setDownload([])
    status.className = ''

    try {
        status.textContent = 'Подключение…'
        const comparisons = await experiment(controller.signal)
        status.textContent = `Готово · сравнений выполнено ${comparisons}`
    } catch (error) {
        status.className = controller.signal.aborted ? '' : 'error'
        status.textContent = controller.signal.aborted ? 'Остановлено' : String(error)
    } finally {
        settings.disabled = false
        recovery.disabled = false
        stop.hidden = true
        progress.hidden = true
        stop.onclick = null
    }
}

async function runLoad(cases, signal) {
    const reports = []
    for (const [index, [path, channel]] of cases.entries()) {
        const title = describe(path, channel)
        status.textContent = `${title} · Подключение…`
        const pair = await compareLoad({
            count: Number(count.value),
            durationMs: parseInt(duration.value, 10) * 1000,
            scenario: path,
            fault: channel,
            signal,
            onProgress(mode, fraction) {
                const step = mode === 'uniform' ? 0 : 1
                progress.value = (index + (step + fraction) / 2) / cases.length
                status.textContent = `${index + 1}/${cases.length} · ${title} · ${modes[mode]} · ${Math.round(fraction * 100)}%`
            }
        })
        signal.throwIfAborted()
        reports.push(...pair)
        setDownload(reports)
        results.append(createComparison(title, pair))
    }
    return cases.length
}

async function runRecovery(signal) {
    const reports = await compareRecovery({
        signal,
        onProgress(label, fraction) {
            progress.value = fraction
            status.textContent = `${label} · ${Math.round(fraction * 100)}%`
        }
    })
    signal.throwIfAborted()
    setDownload(reports)
    for (let index = 0; index < reports.length; index += 2) {
        results.append(createRecoveryComparison(reports[index].recovery, reports[index + 1].recovery))
    }
    return reports.length / 2
}

function createRecoveryComparison(baseline, retry) {
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    heading.textContent = baseline.title
    const description = document.createElement('p')
    const difference = retry.bytes - baseline.bytes
    description.textContent = `Изменение объёма отправки по всей группе с учётом квитанций ${difference > 0 ? '+' : ''}${difference} Б.`
    const pair = [baseline, retry]
    const table = createTable('Обычная', 'Досрочная')
    appendMetrics(table, 'Машина 15 → клиент 10', pair, [
        ['Пауза, мс', 'gapMs', 1],
        ['Период, мс', 'intervalMs', 1],
        ['Сверх периода, мс', 'excessMs', 1],
        ['Досрочных отправок', 'retries'],
        ['Потеряно квитанций', 'lostAcks'],
        ['Вся группа, Б', 'bytes'],
        ['Квитанции, Б', 'ackBytes'],
        ['Работа за такт P95, мс', 'workP95Ms', 2],
        ['Пропущено тактов', 'skipped']
    ])
    if (baseline.safety) {
        appendMetrics(table, 'Возврат после обрыва', pair.map(report => report.safety), [
            ['Проверок контакта', 'attempts'],
            ['Запрет по возрасту', 'staleBlocked'],
            ['Запрет при пересечении', 'overlapBlocked'],
            ['Ошибочных допусков', 'unsafe']
        ])
    }
    box.append(heading, description, table)
    if (baseline.safety) {
        const note = document.createElement('p')
        note.textContent = 'Допуск к контакту проверяется по заданным траекториям без передачи статуса по сети и без расчёта удара. В одной пробе возможны обе причины запрета.'
        box.append(note)
    }
    box.append(createRecoveryTimeline(pair))
    return box
}

function createRecoveryTimeline(pair) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = 'Моменты доставки и пропусков'
    const table = createTable('Обычная', 'Досрочная')
    appendMetrics(table, 'Доставка относительно старта, мс', pair, [
        ['Последняя до середины заезда', 'beforeMs', 1],
        ['Первая после середины', 'afterMs', 1]
    ])
    appendMetrics(table, 'Номер такта', pair, [
        ['Потеря', 'lostTick'],
        ['Досрочная отправка', 'retryTick']
    ])
    if (pair[0].safety) {
        appendMetrics(table, 'Возврат относительно старта, мс', pair.map(report => report.safety), [
            ['Последний снимок 2 Гц', 'lastFarMs', 1],
            ['Блокировка у клиента', 'localBlockMs', 1],
            ['Призрак у хоста', 'hostGhostMs', 1],
            ['Первый снимок 60 Гц', 'firstNearMs', 1],
            ['Машины разошлись', 'releaseMs', 1],
            ['Контакт разрешён', 'contactMs', 1]
        ])
    }
    details.append(summary, table)
    return details
}

function createTable(first = modes.uniform, second = modes.adaptive) {
    const table = document.createElement('table')
    const row = table.insertRow()
    for (const label of ['Показатель', first, second]) {
        const heading = document.createElement('th')
        heading.textContent = label
        row.append(heading)
    }
    return table
}

function appendMetrics(table, title, pair, fields) {
    const heading = document.createElement('th')
    heading.colSpan = 3
    heading.textContent = title
    table.insertRow().append(heading)

    for (const [label, key, precision = 0] of fields) {
        const row = table.insertRow()
        const name = document.createElement('th')
        name.textContent = label
        row.append(name)
        for (const report of pair) {
            const value = report[key]
            row.insertCell().textContent = Number.isFinite(value) ? value.toFixed(precision) : '—'
        }
    }
}

function createComparison(title, pair) {
    const [uniform, adaptive] = pair
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    heading.textContent = title
    const description = document.createElement('p')
    description.textContent = `Участников ${uniform.count} · по ${uniform.durationMs / 1000} с на режим`
    if (uniform.outMbps > 0) {
        const change = (adaptive.outMbps / uniform.outMbps - 1) * 100
        description.textContent += ` · Изменение общего потока ${change > 0 ? '+' : ''}${change.toFixed(1)}%`
    }

    const table = createTable()
    appendMetrics(table, 'Вся группа', pair, [
        ['Исходящий поток, Мбит/с', 'outMbps', 3],
        ['Связей', 'links'],
        ['Средний RTT при подключении, мс', 'rttMs', 1],
        ['Пропущено тактов', 'skipped'],
        ['Работа за такт P95, мс', 'workP95Ms', 2]
    ])
    const distance = uniform.scenario === 'dense' ? 'до 30 м' : 'при сближении на 30–60 м'
    const freshness = [
        ['Всего проб', 'samples'],
        ['Без снимка', 'missing'],
        ['Проб с целью 60 Гц', 'fullRate'],
        ['Возраст P95, мс', 'p95Ms'],
        ['Макс. возраст, мс', 'maxMs', 1]
    ]
    appendMetrics(table, `Снимки у клиентов ${distance}`, pair.map(report => report.approach), freshness)
    if (uniform.scenario === 'approach') {
        appendMetrics(table, 'Встречная пара 3 и 4 · 30–60 м · по 50 м/с', pair.map(report => report.headOn), freshness)
        appendMetrics(table, 'Встречная пара 3 и 4 · вход в зону 30 м', pair.map(report => report.entry),
            freshness.filter(([, key]) => key !== 'p95Ms'))
    }
    appendMetrics(table, 'Смена хоста · клиенты', pair.map(report => report.transfer), [
        ['Ожидалось', 'expected'],
        ['Восстановлено', 'recovered'],
        ['Последнее восстановление, мс', 'lastMs', 1],
        ['Макс. пауза, мс', 'gapMs', 1]
    ])
    appendMetrics(table, 'Смена хоста · потоки от каждой машины к клиентам', pair.map(report => report.streams), [
        ['Ожидалось', 'expected'],
        ['Восстановлено', 'recovered'],
        ['Последнее восстановление, мс', 'lastMs', 1],
        ['Макс. пауза, мс', 'gapMs', 1],
        ['Макс. превышение прежнего интервала, мс', 'excessMs', 1]
    ])
    appendMetrics(table, 'Направление с наибольшей паузой', pair.map(report => report.streams.worst ?? {}), [
        ['Машина', 'from'],
        ['Клиент', 'to'],
        ['Пауза, мс', 'gapMs', 1]
    ])
    if (uniform.count === 16) {
        appendMetrics(table, 'Машина 15 → клиент 10', pair.map(report => report.streams.target ?? {}), [
            ['Пауза, мс', 'gapMs', 1]
        ])
    }
    appendMetrics(table, 'Минимальная частота от одного источника, Гц', pair.map(report => report.nodes.map(node => node.minHz)), [
        ['Узел 0 · хост → резерв', 0, 1],
        ['Узел 1 · резерв → хост', 1, 1],
        ['Узел 2 · резерв', 2, 1]
    ])
    box.append(heading, description, table, createRoleDetails(pair))
    return box
}

function createRoleDetails(pair) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = 'Трафик и очереди по ролям'
    const note = document.createElement('p')
    note.textContent = 'Потоки в Мбит/с на участника с заголовками приложения, без расходов WebRTC. Частота по свежим снимкам одной чужой машины. Очереди в байтах на пике. При перегрузке каждый перенос отправки учитывается как пропуск, в том числе повторный для того же направления.'
    const traffic = createTable()
    for (const { role, members } of pair[0].roles) {
        const group = pair.map(report => report.roles.find(entry => entry.role === role))
        appendMetrics(traffic, `${roles[role]} × ${members}`, group, [
            ['Отправлено', 'outMbps', 3],
            ['Полезная нагрузка', 'payloadMbps', 3],
            ['Получено', 'inMbps', 3],
            ['Частота, Гц', 'hz', 1],
            ['Очередь канала', 'queueBytes'],
            ['Очередь модели', 'simulatedQueueBytes'],
            ['Отправок с пропусками', 'dropped'],
            ['Пропущено снимков', 'droppedStates'],
            ['Отклонено при приёме', 'rejected']
        ])
    }
    details.append(summary, note, traffic)
    return details
}
