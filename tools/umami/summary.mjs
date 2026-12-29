const count = (rows, key) => rows.filter(row => Number(row.data[key]) > 0).length
const sum = (rows, key) => rows.reduce((n, row) => n + Number(row.data[key] ?? 0), 0)
const named = (rows, name) => rows.filter(row => row.name === name)
const ratio = (n, total) => total ? n + '/' + total + ' (' + (100 * n / total).toFixed(1) + '%)' : '—'
const mean = (n, total) => total ? (n / total).toFixed(1) : '—'

function percentile(rows, key, p = 0.95) {
    const values = rows.map(row => Number(row.data[key])).filter(Number.isFinite).sort((a, b) => a - b)
    return values.length ? values[Math.ceil(p * values.length) - 1] + ' (n=' + values.length + ')' : '—'
}

function groups(rows, label) {
    const safeLabel = row => (label(row) || 'неизвестно').replace(/[^\p{L}\d ._/-]/gu, '').slice(0, 80)
    return [...Map.groupBy(rows, safeLabel)].sort(([a], [b]) => a.localeCompare(b, 'ru'))
}

function table(lines, title, header, rows) {
    if (!rows.length) return
    lines.push('', '### ' + title, '', '| ' + header.join(' | ') + ' |', '|' + ' --- |'.repeat(header.length))
    for (const row of rows) lines.push('| ' + row.join(' | ') + ' |')
}

function requests(lines, events) {
    const searches = named(events, 'room_search')
    const entries = named(events, 'room_entry')
    const ok = searches.filter(e => e.data.result === 'ok')
    const rows = []
    function add(label, attempts, success) {
        if (!attempts.length) return
        const completed = attempts.filter(e => e.data.result !== 'cancelled')
        const passed = completed.filter(e => e.data.result === success)
        rows.push([label, attempts.length, attempts.length - completed.length,
            ratio(passed.length, completed.length), ratio(completed.filter(e => e.data.result === 'error').length, completed.length),
            completed.filter(e => e.data.result === 'not_started').length, percentile(passed, 'ms')])
    }
    add('Поиск', searches, 'ok')
    for (const [action, attempts] of groups(entries, e => e.data.action)) {
        add(action, attempts, 'admitted')
        for (const [stage, part] of groups(attempts, e => e.data.stage)) add(action + ' / ' + stage, part, 'admitted')
    }
    table(lines, 'Каталог и допуск без отмен', ['Запрос', 'Всего', 'Отмены', 'Успех', 'Ошибка', 'Не начат', 'P95 успеха, мс'], rows)
    if (searches.length) lines.push('', 'Со свободными местами среди успешных поисков — ' + ratio(count(ok, 'available'), ok.length)
        + '. Сразу видны строки — ' + ratio(count(searches, 'preview'), searches.length) + '.')
}

function drives(lines, events) {
    const rides = events.filter(e => /^(room|solo)_(start|progress|session|shared)$/.test(e.name))
    const mode = e => e.name.split('_')[0]
    function stats(label, rows) {
        const starts = rows.filter(e => e.name.endsWith('_start'))
        const finals = rows.filter(e => e.name.endsWith('_session'))
        const five = rows.filter(e => e.name.endsWith('_progress') && Number(e.data.minutes) === 5)
        return [label, starts.length, finals.length, ratio(count(starts, 'repeat'), starts.length),
            ratio(five.length, starts.length), label.startsWith('room') ? ratio(named(rows, 'room_shared').length, starts.length) : '—',
            mean(sum(finals, 'activeSeconds'), finals.length)]
    }
    const totals = groups(rides, mode).map(([label, rows]) => stats(label, rows))
    for (const [role, rows] of groups(rides.filter(e => mode(e) === 'room'), e => e.data.role)) {
        totals.push(stats('room / ' + role, rows))
    }
    const header = ['Режим', 'Старты', 'Итоги', 'Повтор', '5 мин', 'Видел человека', 'Среднее активное время, с']
    table(lines, 'Заезды и начальная роль', header, totals)
    const starts = named(events, 'room_start')
    if (starts.length) lines.push('', 'Старты в комнатах с ботами — ' + ratio(count(starts, 'bots'), starts.length) + '.')
    table(lines, 'Трассы', header, groups(rides, e => mode(e) + ' / ' + e.data.track)
        .map(([label, rows]) => stats(label, rows)).sort((a, b) => b[1] - a[1]))

    const sessions = rides.filter(e => e.name.endsWith('_session'))
    const device = e => mode(e) + ' / ' + e.device
    table(lines, 'Производительность по итогам', ['Режим / устройство', 'Итоги', 'Медиана FPS', 'С остановками', 'Остановок/ч', 'Ошибки Worker'],
        groups(sessions, device).map(([label, rows]) => [label, rows.length, percentile(rows, 'fps', 0.5),
            ratio(count(rows, 'interruptions'), rows.length), mean(sum(rows, 'interruptions') * 3600, sum(rows, 'activeSeconds')),
            rows.filter(e => e.data.reason === 'worker_error').length]))
    table(lines, 'Связь по итогам Track Day', ['Устройство', 'Восстановление', 'P95 максимума, мс', 'Выход при восстановлении', 'Смена хоста', 'Через резерв'],
        groups(named(events, 'room_session'), e => e.device).map(([label, rows]) => {
            const affected = rows.filter(e => Number(e.data.recoveries) > 0)
            return [label, ratio(affected.length, rows.length), percentile(affected, 'maxRecoveryMs'), count(affected, 'recovering'),
                ratio(count(rows, 'hostChanges'), rows.length), ratio(count(rows, 'viaBackup'), rows.length)]
        }))
    table(lines, 'Отдельные остановки физики', ['Режим / устройство / роль / причина', 'Событий', 'P95 отставания, мс', 'P95 возраста ввода, мс'],
        groups(named(events, 'simulation_interruption'), e => [e.data.mode, e.device, e.data.role, e.data.cause].filter(Boolean).join(' / '))
            .map(([label, rows]) => [label, rows.length, percentile(rows, 'lagMs'), percentile(rows, 'inputAgeMs')]))
}

function relays(lines, events) {
    const outcomes = ['blocked', 'restricted', 'rate-limited', 'timeout', 'error']
    const operations = []
    const comparisons = []
    for (const [relay, rows] of groups(named(events, 'relay_health'), e => e.data.relay)) {
        const total = key => sum(rows, key)
        for (const op of ['search', 'subscribe', 'publish', 'refresh', 'signal']) {
            const ok = total(op + '_ok')
            const errors = outcomes.map(result => total(op + '_' + result))
            if (ok + errors.reduce((a, b) => a + b) !== total(op)) throw new Error('Неполные счётчики relay_health.')
            operations.push([relay, op, ratio(ok, total(op)), ...errors])
        }
        comparisons.push([relay, rows.length, mean(total('searchTotalMs'), total('search_ok')),
            percentile(rows, 'searchMaxMs', 1), ratio(total('missingListings'), total('comparedListings')),
            ratio(total('mismatches'), total('comparisons'))])
    }
    table(lines, 'Реле по операциям', ['Реле', 'Операция', 'Успех', ...outcomes], operations)
    table(lines, 'Чтение реле, включая фоновые запросы', ['Реле', 'Сводок', 'Среднее, мс', 'Максимум, мс', 'Пропуски объявлений', 'Расхождения поисков'], comparisons)
}

function turnix(lines, events) {
    const checks = named(events, 'turnix_health').filter(e => e.data.source === 'github')
    const scheduled = checks.filter(e => e.data.result === 'ok' && e.data.stage === 'relay')
    if (scheduled.length) {
        lines.push('', 'Плановые проверки Turnix с успешным обменом по обоим транспортам — ' + scheduled.length
            + '. RTT p95 в мс из сети GitHub, UDP ' + percentile(scheduled, 'udpMs') + ', TLS ' + percentile(scheduled, 'tlsMs') + '.')
    }
    const issues = checks.filter(e => e.data.result !== 'ok')
    table(lines, 'Сбои Turnix из GitHub Actions', ['Этап / транспорт / результат / причина / HTTP', 'События', 'Эхо / пары', 'ICE 701'],
        groups(issues, ({ data }) => [data.stage, data.mode, data.result, data.reason, data.httpStatus]
            .map(value => value || '-').join(' / '))
            .map(([label, rows]) => [label, rows.length, ratio(sum(rows, 'passed'), sum(rows, 'pairs')), sum(rows, 'ice701')]))
}

export function summarize({ selected, selectedEvents = selected.length, missingVersion, unmatched, total, usage = new Map(), undated }, period) {
    const lines = ['# yaGonka · Umami', '', period, '',
        'Выбрано событий: ' + selectedEvents + ' из ' + total + '. Без версии до фильтра: ' + missingVersion + '.']
    if (selected.length !== selectedEvents) lines.push('', 'Строк после разделения сводок реле — ' + selected.length + '.')
    if (unmatched) lines.push('', 'Не найдено свойств, исключено событий: ' + unmatched + '.')
    table(lines, 'Расход Umami Hobby по строкам выгрузки за выбранные даты, все версии',
        ['Месяц UTC', 'Просмотры', 'События', 'Свойства', 'Данные сессий', 'Всего', 'Из них Turnix', 'Из 100 000'],
        [...usage].sort(([a], [b]) => a.localeCompare(b)).map(([month, row]) => {
            const units = row.views + row.custom + row.properties + row.sessionData
            return [month, row.views, row.custom, row.properties, row.sessionData, units, row.turnix, (units / 1000).toFixed(3) + '%']
        }))
    if (undated) lines.push('', 'Строк свойств без даты во всей выгрузке, не вошедших в расчёт расхода — ' + undated + '.')
    for (const [month, row] of usage) {
        const largest = [...row.byName].sort((a, b) => b[1] - a[1]).slice(0, 5)
        if (largest.length) lines.push('', month + ' · Наибольший расход по именованным строкам с учётом свойств — '
            + largest.map(([name, units]) => name + ' (' + units + ')').join(', ') + '.')
    }
    if (!selected.length) lines.push('', 'Нет профильных событий за выбранный период и версию.')
    else lines.push('', 'Старты и итоги считаются независимо. Пропуски и границы периода могут исказить доли от стартов. Повтор относится к той же странице. Прочерк означает отсутствие данных.')
    for (const [build, events] of groups(selected, e => e.build)) {
        lines.push('', '## ' + build)
        requests(lines, events)
        drives(lines, events)
        relays(lines, events)
        turnix(lines, events)
        table(lines, 'Ошибки подготовки трасс, включая повторные попытки', ['Трасса / этап', 'Ошибки'],
            groups(named(events, 'track_load_error'), e => e.data.track + ' / ' + e.data.stage)
                .map(([label, rows]) => [label, rows.length]).sort((a, b) => b[1] - a[1]))
    }
    return lines.join('\n')
}
