import { compareLoad } from './load.js'
import { compareRecovery } from './loadRecovery.js'
import { compareProfiles } from './loadProfiles.js'
import { measureAgreementCost } from './agreementCost.js'

const settings = document.querySelector('#settings')
const recovery = document.querySelector('#recovery')
const measureCost = document.querySelector('#measureCost')
const profileActions = document.querySelector('.profileActions')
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
measureCost.onclick = () => run(runAgreementCost)
document.querySelector('#profiles').onclick = () => run(runProfiles)
document.querySelector('#congested').onclick = () => run(signal => runProfiles(signal, { congestedOnly: true }))
document.querySelector('#partial').onclick = () => run(signal => runProfiles(signal, { partialOnly: true }))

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
    measureCost.disabled = true
    profileActions.disabled = true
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
        measureCost.disabled = false
        profileActions.disabled = false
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

function showProgress(label, fraction) {
    progress.value = fraction
    status.textContent = `${label} · ${Math.round(fraction * 100)}%`
}

async function runAgreementCost(signal) {
    const reports = await measureAgreementCost({
        signal,
        onProgress(fraction, warmup) {
            showProgress(warmup ? 'Прогрев' : 'Согласование контакта', fraction)
        }
    })
    signal.throwIfAborted()
    setDownload(reports)
    results.append(createCostSummary(reports))
    document.querySelector('#agreementCost').scrollIntoView()
    return reports.length / 2
}

function createCostSummary(reports) {
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    heading.textContent = 'Согласование · мкс за такт'
    const table = document.createElement('table')
    const header = table.insertRow()
    for (const title of ['Роль · пар', 'P50', 'P95', '↑ Б/с']) {
        const cell = document.createElement('th')
        cell.textContent = title
        header.append(cell)
    }
    for (const report of reports) {
        const row = table.insertRow()
        const name = document.createElement('th')
        name.textContent = `${report.role === 'host' ? 'Хост' : 'Клиент'} · ${report.pairs}`
        row.append(name)
        row.insertCell().textContent = report.medianUs.toFixed(2)
        row.insertCell().textContent = report.p95Us.toFixed(2)
        row.insertCell().textContent = String(report.bytesPerSecond)
    }
    const note = document.createElement('p')
    const { blocks, blockTicks, warmupBlocks, hz } = reports[0]
    note.textContent = `P50 и P95 средних за блок. Измерено ${blocks} × ${blockTicks} такта после ${warmupBlocks} блоков прогрева. Исходящие статусы при ${hz} Гц.`
    const save = document.createElement('a')
    save.href = download.href
    save.download = 'agreement-cost.json'
    save.textContent = 'Скачать JSON замера'
    box.append(heading, table, note, save)
    return box
}

async function runRecovery(signal) {
    const reports = await compareRecovery({ signal, onProgress: showProgress })
    signal.throwIfAborted()
    setDownload(reports)
    for (let index = 0; index < reports.length; index += 2) {
        const pair = [reports[index].recovery, reports[index + 1].recovery]
        const comparison = pair[0].agreement
            ? createAgreementComparison(pair, reports[index].profile.stableIntervals)
            : createRecoveryComparison(pair)
        results.append(comparison)
    }
    return reports.length / 2
}

async function runProfiles(signal, options = {}) {
    const columns = options.congestedOnly || options.partialOnly ? ['Прежние', 'Новые'] : ['Без досылки', 'С досылкой']
    const completed = []
    const reports = await compareProfiles({
        signal,
        ...options,
        onProgress: showProgress,
        onPair(pair) {
            signal.throwIfAborted()
            completed.push(...pair)
            setDownload(completed)
            results.append(createProfileComparison(pair, columns))
        }
    })
    signal.throwIfAborted()
    return reports.length / 2
}

function createProfileComparison(pair, columns) {
    const [baseline] = pair
    const dense = baseline.scenario === 'dense'
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    const { title, rttMs, pauseMs } = baseline.profile
    heading.textContent = `${title} · RTT ${rttMs} мс · ${baseline.durationMs / 1000} с`
    if (pauseMs) heading.textContent += ` · пауза ${pauseMs} мс`
    const table = createTable(...columns)
    const summary = pair.map(report => ({
        host: report.roles.find(role => role.role === 'host').outMbps,
        client: report.roles.find(role => role.role === 'client').outMbps,
        reserve: report.roles.find(role => role.role === 'reserve').outMbps,
        age: (dense ? report.approach : report.near).p95Ms,
        work: report.workP95Ms,
        exceeded: report.gaps.directions ? report.gaps.exceeded * 100 / report.gaps.directions : null,
        distant: report.distant.directions ? report.distant.exceeded * 100 / report.distant.directions : null,
        distantP99: report.distant.p99Ms,
        unfinished: report.distant.unfinishedMaxMs,
        unsafe: report.contact.unsafe,
        falseCancellations: report.delivery.falseCancellations,
        ackBytes: report.delivery.ackBytes
    }))
    appendMetrics(table, 'Сводка по группе', summary, [
        ['Направлений с превышением, %', 'exceeded', 1],
        ['С превышением на 2 Гц, %', 'distant', 1],
        ['Пауза на 2 Гц P99, мс', 'distantP99', 1],
        ['Макс. незакрытая на 2 Гц, мс', 'unfinished', 1],
        [dense ? 'Возраст в группе P95, мс' : 'Возраст на 30 м P95, мс', 'age'],
        ['Ошибочных допусков', 'unsafe'],
        ['Ложных отмен досылки', 'falseCancellations'],
        ['Квитанции, Б', 'ackBytes'],
        ['Работа за такт P95, мс', 'work', 2]
    ])
    appendMetrics(table, 'Отправка на участника, Мбит/с', summary, [
        ['Хост', 'host', 3],
        ['Резерв', 'reserve', 3],
        ['Обычный игрок', 'client', 3]
    ])
    box.append(heading)
    if (baseline.partial) box.append(createPartialTable(pair.map(report => report.partial), columns))
    box.append(table, createContactDetails(pair, dense, columns), createProfileDetails(pair, dense, columns))
    return box
}

function createPartialTable(batch, columns) {
    const table = createTable(...columns)
    appendMetrics(table, 'Частичный приём у клиента 10', batch, [
        ['Такт отправки пачки', 'targetTick'],
        ['Маска принятых', 'acceptedMask'],
        ['Маска отклонённых', 'rejectedMask']
    ])
    for (const key of ['received', 'refused']) {
        const owners = batch.map(report => report[key])
        appendMetrics(table, `Машина ${owners[0].owner} → клиент 10`, owners, [
            ['Возраст, мс', 'ageMs', 1],
            ['Снимок принят', 'accepted'],
            ['Подтверждённый такт', 'ackTick'],
            ['Такт отмены досылки', 'cancelTick'],
            ['Такт досылки', 'retryTick'],
            ['Доставка досылки, мс', 'retryDeliveryMs', 1]
        ])
    }
    return table
}

function createContactDetails(pair, dense, columns) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = 'Показ и допуск к контакту'
    const note = document.createElement('p')
    note.textContent = 'Модель проверяет свежесть в обоих направлениях без физики удара. Для контакта возраст снимка не должен превышать 250 мс. Пробы считаются по направлениям.'
    const table = createTable(...columns)
    const fields = [
        ['Проб', 'samples'],
        ['Нет снимка для показа', 'unavailable'],
        ['Видимых старше 250 мс', 'staleVisible'],
        ['Из них старше 250 мс при приёме', 'displayOnlyAtReceipt'],
        ['Мин. возраст таких снимков, мс', 'minAgeMs', 1],
        ['Макс. возраст, мс', 'maxAgeMs', 1],
        ['Из них без допуска', 'blockedVisible'],
        ['Всего допусков', 'admitted'],
        ['Ошибочных допусков', 'unsafe']
    ]
    appendMetrics(table, 'До 30 м после прогрева', pair.map(report => report.contact), fields)
    if (!dense) appendMetrics(table, 'При входе в зону 30 м', pair.map(report => report.nearContact), fields)
    details.append(summary, note, table)
    return details
}

function createProfileDetails(pair, dense, columns) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = 'Свежесть, интервалы, квитанции и очереди'
    const note = document.createElement('p')
    note.textContent = 'Доля направлений учитывает хотя бы одно превышение среди направлений с замерами. Досылка считается по состояниям машин, квитанция — по пакетам. Время до квитанции включает ожидание такта клиента.'
    const table = createTable(...columns)
    const fields = [
        ['Проб', 'samples'],
        ['Без снимка', 'missing'],
        ['Старше 250 мс', 'stale'],
        ['Проб с целью 60 Гц', 'fullRate'],
        ['Возраст P95, мс', 'p95Ms'],
        ['Макс. возраст, мс', 'maxMs', 1]
    ]
    if (dense) {
        appendMetrics(table, 'В плотной группе после прогрева', pair.map(report => report.approach), fields)
    } else {
        appendMetrics(table, 'При каждом входе в зону 30 м', pair.map(report => report.near), fields)
        appendMetrics(table, 'Встречная пара 3 и 4 на 30 м', pair.map(report => report.entry), fields)
    }
    const intervals = [
        ['Направлений', 'directions'],
        ['С превышением', 'exceeded'],
        ['Интервалов', 'intervals'],
        ['Сверх периода', 'overdue'],
        ['Из них незакрытых', 'unfinished'],
        ['Макс. незакрытая пауза, мс', 'unfinishedMaxMs', 1],
        ['Пауза P95, мс', 'p95Ms', 1],
        ['Пауза P99, мс', 'p99Ms', 1],
        ['Макс. пауза, мс', 'maxMs', 1],
        ['Превышение P95, мс', 'excessP95Ms', 1],
        ['Макс. превышение, мс', 'excessMaxMs', 1]
    ]
    appendMetrics(table, 'Все частоты', pair.map(report => report.gaps), intervals)
    appendMetrics(table, 'Дальние потоки · 2 Гц', pair.map(report => report.distant), intervals)
    if (pair.some(report => report.distant.worst)) {
        const worst = pair.map(report => report.distant.worst ?? {})
        appendMetrics(table, 'Наибольшая пауза на 2 Гц', worst, [
            ['Машина', 'from'],
            ['Клиент', 'to'],
            ['Начало, мс', 'startMs', 1],
            ['Конец замера паузы, мс', 'endMs', 1],
            ['Поступил свежий снимок', 'closed'],
            ['Потери', 'loss'],
            ['Пропуски при перегрузке, включая повторные', 'congested'],
            ['Пропуски при ограничении размера пакета', 'budget'],
            ['Пропуски из-за очереди', 'queue']
        ])
        appendMetrics(table, 'Отклонено в течение паузы', worst, [
            ['По возрасту', 'age'],
            ['Мин. возраст отказа, мс', 'minAgeMs', 1],
            ['Макс. возраст отказа, мс', 'maxAgeMs', 1],
            ['По номеру снимка', 'sequence'],
            ['Дубликаты', 'duplicate'],
            ['Другое появление', 'appearance'],
            ['Другое поколение', 'generation']
        ])
    }
    appendMetrics(table, 'Доставка', pair.map(report => report.delivery), [
        ['Только для показа', 'displayOnly'],
        ['Частично принятых пачек', 'partialBatches'],
        ['Отменено досылок', 'cancelled'],
        ['Всего досылок', 'retries'],
        ['Полезных досылок', 'retryUseful'],
        ['Лишних досылок', 'retryExtra'],
        ['Из них с поздней квитанцией', 'ackLate'],
        ['Не приняты оба снимка', 'retryMissed'],
        ['Пакетов с квитанцией', 'ackPackets'],
        ['До квитанции P95, мс', 'ackP95Ms', 1],
        ['До квитанции макс., мс', 'ackMaxMs', 1],
        ['Осталось в очереди', 'pending']
    ])
    for (const { role } of pair[0].roles) {
        const group = pair.map(report => report.roles.find(entry => entry.role === role))
        appendMetrics(table, roles[role], group, [
            ['Пик очереди канала, Б', 'queueBytes'],
            ['Пик очереди модели, Б', 'simulatedQueueBytes'],
            ['Отправок с пропусками', 'dropped'],
            ['Пропущено снимков', 'droppedStates']
        ])
    }
    appendMetrics(table, 'Вся группа', pair, [
        ['Направлений без снимков', 'unseen'],
        ['Пропущено тактов', 'skipped']
    ])
    details.append(summary, note, table)
    return details
}

function createAgreementComparison(pair, stableIntervals) {
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    heading.textContent = pair[0].title
    const description = document.createElement('p')
    description.textContent = 'Машины 15 и 10 · RTT 200 мс · без досылки. По сети хост разрешает контакт для исходного такта после ответа обеих машин. Время указано от старта, задержка допуска — от восстановления связи у обеих машин.'
    const table = createTable('В памяти', 'По сети')
    const agreements = pair.map(report => report.agreement)
    appendMetrics(table, 'Допуск к контакту', agreements, [
        ['Проверок контакта', 'attempts'],
        ['Согласны обе машины', 'bilateral'],
        ['Согласна только одна', 'unilateral'],
        ['Из них при старой позе или пересечении', 'unsafeUnilateral'],
        ['Запрет по возрасту', 'staleBlocked'],
        ['Запрет при пересечении', 'overlapBlocked'],
        ['Итоговых допусков', 'admitted'],
        ['Ошибочных допусков', 'unsafe']
    ])
    for (const index of agreements[0].periods.keys()) {
        const periods = agreements.map(({ periods }) => periods[index])
        const { pauseMs, pauseToMs, resumeFromMs, resumeToMs } = periods[0]
        const pause = index === 0 ? `Пауза доставки всей группе с ${pauseMs} до ${resumeFromMs} мс`
            : `Паузы приёма у №15 с ${pauseMs} до ${resumeFromMs} мс и у №10 с ${pauseToMs} до ${resumeToMs} мс`
        const { startMs, endMs } = stableIntervals[index]
        const title = `${pause}. Без искусственных потерь и перестановок с ${startMs} до ${endMs} мс`
        appendMetrics(table, title, periods.map(period => ({
            ...period, entryAdmitted: period.entryMs === null ? null : period.entryAdmitted
        })), [
            ['Вход в 30 м, мс', 'entryMs', 1],
            ['Допуск при входе', 'entryAdmitted'],
            ['Готов №15, мс', 'readyFromMs', 1],
            ['Готов №10, мс', 'readyToMs', 1],
            ['Машины разошлись, мс', 'releaseMs', 1],
            ['Согласны обе машины, мс', 'bilateralMs', 1],
            ['Итоговый допуск, мс', 'contactMs', 1],
            ['Задержка допуска, мс', 'delayMs', 1]
        ])
    }
    appendMetrics(table, 'Обмен статусами', agreements, [
        ['Отправлено', 'sent'],
        ['Получено', 'received'],
        ['Из них отклонено', 'rejected'],
        ['Статусы, Б', 'statusBytes']
    ])
    appendMetrics(table, 'Вся группа', pair, [
        ['Отправлено, Б', 'bytes'],
        ['Работа за такт P95, мс', 'workP95Ms', 2],
        ['Пропущено тактов', 'skipped']
    ])
    box.append(heading, description, table)
    return box
}

function createRecoveryComparison(pair) {
    const [baseline, retry] = pair
    const box = document.createElement('article')
    box.className = 'panel'
    const heading = document.createElement('h2')
    heading.textContent = baseline.title
    const description = document.createElement('p')
    const difference = retry.bytes - baseline.bytes
    description.textContent = `Изменение объёма отправки по всей группе с учётом квитанций ${difference > 0 ? '+' : ''}${difference} Б.`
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
            const cell = row.insertCell()
            if (typeof value === 'boolean') cell.textContent = value ? 'Да' : 'Нет'
            else cell.textContent = Number.isFinite(value) ? value.toFixed(precision) : '—'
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
