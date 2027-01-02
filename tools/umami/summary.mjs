import turnFields from '../../src/app/turnFields.json' with { type: 'json' }
import roleFields from '../../src/multiplayer/roleFields.json' with { type: 'json' }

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

const routeName = /^(unknown|(direct|local|remote|both)-(udp|tcp|tls|unknown))$/
const isTurn = path => /^(local|remote|both)-/.test(path)

function turnSummary(text, maxLevel = turnFields.length) {
    if (text === undefined) return {}
    if (typeof text !== 'string' || !/^[1-9](?:\.(?:[1-9a-z][0-9a-z]*)?)*$/.test(text) || text.endsWith('.')) {
        throw new Error('Некорректная сводка TURN.')
    }
    const [level, ...values] = text.split('.')
    const fields = turnFields.slice(0, Number(level)).flat()
    if (Number(level) > maxLevel || values.length > fields.length) throw new Error('Неизвестный формат сводки TURN.')
    return Object.fromEntries(fields.map((key, index) => {
        const value = Number.parseInt(values[index] || '0', 36)
        if (!Number.isSafeInteger(value)) throw new Error('Некорректный счётчик TURN.')
        return [key, value]
    }))
}

function iceSummary(data) {
    const parts = Object.keys(data).filter(key => /^ice\d+$/.test(key))
    if (!parts.length) return
    if (parts.some((_, index) => data['ice' + index] === undefined)) {
        throw new Error('Нарушена нумерация частей ICE.')
    }
    const { counts, routes, roles = [], t } = JSON.parse(parts.map((_, index) => data['ice' + index]).join(''))
    const valid = row => row && typeof row === 'object' && !Array.isArray(row)
        && Object.values(row).every(value => Number.isSafeInteger(value) && value >= 0)
    if (!valid(counts) || !routes || typeof routes !== 'object' || Array.isArray(routes)
        || Object.entries(routes).some(([path, row]) => !routeName.test(path) || !valid(row))) {
        throw new Error('Некорректные счётчики ICE.')
    }
    if (!Array.isArray(roles) || roles.length > roleFields.length
        || !roles.every(value => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error('Некорректные счётчики выбора ролей.')
    }
    roles.forEach((value, index) => { counts[roleFields[index]] = value })
    return { counts, routes, turn: turnSummary(t) }
}

function roomRoutes(lines, finals) {
    const total = key => sum(finals, key)
    const attempts = total('viaTry')
    const active = total('viaOn')
    const transit = total('transit')
    if (attempts || active || transit || total('viaMs')) {
        table(lines, 'Перенос снимков через посредника',
            ['Включено из предложенных', 'Отказы до включения', 'Возвраты', 'Время путей, с', 'Отказы отправки на втором участке'],
            [[ratio(active, attempts), total('viaFail'), total('viaBack'), (total('viaMs') / 1000).toFixed(1),
                ratio(total('transitMiss'), transit)]])
        lines.push('', 'Переходы учитывает хост, отказы пересылки — посредник. Смена состава может прервать подготовку без отказа.')
    }
    const applied = total('renew')
    const failed = total('renewFail')
    if (applied + failed) {
        lines.push('', 'Продления TURN с подтверждённым применением ICE — ' + ratio(applied, applied + failed)
            + '. Подтверждение не гарантирует доставку снимков после продления.')
    }
}

function roleSelection(lines, finals) {
    const total = key => sum(finals, 'role' + key)
    const scenarios = [['Reserve', 'Резерв'], ['Rotation', 'Смена по качеству'], ['Leave', 'Выход хоста']]
    const decisions = scenarios.filter(([key]) => total(key))
    if (decisions.length) {
        table(lines, 'Выбор ролей с учётом TURN',
            ['Сценарий', 'Выбран более экономный вариант из сравнений'],
            decisions.map(([key, label]) => [label, ratio(total('Accepted' + key), total(key))]))
        table(lines, 'Почему сохранён исходный выбор',
            ['Нет данных', 'Качество', 'Потери', 'Нет экономии', 'Пинг гостя', 'Средний пинг'],
            [['Unknown', 'Quality', 'Loss', 'Traffic', 'Ping', 'Average'].map(total)])
    }

    const predictions = [['Allow', 'Выбраны'], ['Block', 'Отклонены по пингу']]
        .filter(([key]) => total(key))
    if (predictions.length) {
        table(lines, 'Прогноз для вариантов с экономией TURN',
            ['Варианты', 'Сравнений', 'Игроков в среднем', 'Изменение среднего пинга, мс',
                'Исходно, Б/с', 'Вариант, Б/с', 'Экономия, Б/с', 'Экономия на реле, Б/с'],
            predictions.map(([key, label]) => {
                const n = total(key)
                const average = (field, subtract) => mean(total(key + field) - (subtract ? total(key + subtract) : 0), n)
                const ping = mean(total(key + 'AverageUpMs') - total(key + 'AverageDownMs'), total(key + 'PingCount'))
                return [label, n, average('Size'), ping,
                    average('Base'), average('Pick'), average('Base', 'Pick'), average('BaseRelay', 'PickRelay')]
            }))
        const bands = [['30', '≤ 30'], ['50', '30–50'], ['80', '50–80'], ['100', '80–100'], ['Over', '> 100']]
        table(lines, 'Гость с наименьшим запасом по пингу',
            ['Итоговый пинг, мс', 'Выбрано', 'Отклонено по пингу', 'Средний рост при выборе, мс', 'При отказе, мс'],
            bands.filter(([band]) => total('Allow' + band) + total('Block' + band))
                .map(([band, label]) => {
                    const a = 'Allow' + band
                    const b = 'Block' + band
                    return [label, total(a), total(b), mean(total(a + 'Ms'), total(a)), mean(total(b + 'Ms'), total(b))]
                }))
        lines.push('', 'В расчёте роста улучшение пинга даёт ноль. Прогноз для резерва относится к его возможной работе хостом.')
    }

    const starts = total('StartRotation') + total('StartLeave')
    if (!starts) return
    const n = total('Observed')
    table(lines, 'После плановой передачи хоста',
        ['По качеству', 'При выходе', 'Есть замер', 'Прервано', 'Изменилось число игроков', 'Нет данных'],
        [[total('StartRotation'), total('StartLeave'), ratio(n, starts), total('Interrupted'), total('Changed'), total('Missing')]])
    if (n) {
        table(lines, 'Средние показатели по завершённым окнам',
            ['Окон', 'Отсчётов', 'Игроков', 'Пинг, мс', 'Пинг худшего пути, мс', 'TURN хоста, Б/с'],
            [[n, total('Samples'), ...['Size', 'AverageMs', 'WorstMs', 'Turn'].map(key => mean(total('Observed' + key), n))]])
    }
    lines.push('', 'Замеры нового хоста включают все плановые передачи. Они не связаны с отдельными прогнозами прежнего хоста.')
}

function turnDiagnostics(lines, entries, finals, sessions) {
    const attempts = entries.map(({ data }) => ({ data: turnSummary(data.t, 1) }))
    const http = []
    for (const [label, rows, total] of [['Входы без отмен', attempts, entries.length], ['Заезды', finals, sessions]]) {
        if (!total) continue
        const covered = rows.filter(row => row.data.http429 !== undefined)
        http.push([label, ratio(covered.length, total), covered.length ? sum(covered, 'http429') : '—',
            covered.length ? sum(covered, 'http503') : '—'])
    }
    table(lines, 'Ответы службы выдачи TURN', ['Наблюдение', 'С данными', 'HTTP 429', 'HTTP 503'], http)
    if (!http.length) return
    lines.push('', 'Покрытие считается по событиям, ответы — по запросам. Старые записи и группы, не поместившиеся в сводку, '
        + 'не считаются нулями. Входы и заезды показаны отдельно.')
    if (!sessions) return

    const changes = finals.filter(row => row.data.renewObserved !== undefined)
    const streams = finals.filter(row => row.data.toHostReceived !== undefined)
    lines.push('', 'Заезды с ICE — ' + ratio(finals.length, sessions) + ', с данными о продлениях и сменах пар — '
        + ratio(changes.length, sessions) + ', с данными о снимках — ' + ratio(streams.length, sessions) + '.')
    if (changes.length) {
        const resumed = sum(changes, 'renewResumed')
        const maxGap = changes.reduce((max, row) => Math.max(max, row.data.renewGapMs), 0)
        table(lines, 'Поток после замены соединения и обрывы после смены пары ICE',
            ['Замен с активным потоком', 'Поток возобновился', 'Макс. интервал, мс', 'Смен пар', 'Обрыв за 10 с'],
            [[sum(changes, 'renewObserved'), ratio(resumed, sum(changes, 'renewObserved')), resumed ? maxGap : '—',
                sum(changes, 'changes'), ratio(sum(changes, 'changeDrops'), sum(changes, 'changes'))]])
        lines.push('', 'Активность определяется по последней секунде до замены. Возобновление учитывается до следующей замены '
            + 'или закрытия. Близость обрыва к смене пары не доказывает причинную связь.')
    }
    if (streams.length) {
        table(lines, 'Личные снимки через TURN без пересылки', ['Направление', 'Переходов', 'Пропущено номеров', 'Доля пропусков'],
            [['К хосту', 'toHost'], ['От хоста', 'fromHost']].map(([label, key]) => {
                const received = sum(streams, key + 'Received')
                const skipped = sum(streams, key + 'Skipped')
                return [label, received, skipped, ratio(skipped, received + skipped)]
            }))
        lines.push('', 'Сравниваются соседние принятые снимки одного потока на одном маршруте. Пропуски номеров могут возникать до отправки.')
    }
}

function iceConnections(lines, events) {
    const entries = named(events, 'room_entry').filter(e => e.data.result !== 'cancelled'
        && (e.data.direct || e.data.signal || e.data.catalog || e.data.denied))
    const admitted = entries.filter(e => e.data.result === 'admitted')
    const finals = []
    const links = []
    const sessions = named(events, 'room_session')
    for (const { data } of sessions) {
        const ice = iceSummary(data)
        if (!ice) continue
        finals.push({ data: { ...ice.counts, ...ice.turn, seconds: data.seconds } })
        for (const [path, row] of Object.entries(ice.routes)) links.push({ path, data: row })
    }
    turnDiagnostics(lines, named(events, 'room_entry').filter(e => e.data.result !== 'cancelled'), finals, sessions.length)
    if (!entries.length && !finals.length) return

    if (entries.length) {
        const failures = sum(entries, 'directFailed')
        lines.push('', 'После отказа прямого канала допущено через резервную попытку — '
            + ratio(sum(admitted, 'recovered'), failures) + ', из них с подтверждённым relay — '
            + ratio(sum(admitted, 'relayRecovered'), sum(admitted, 'recovered')) + '.')
        const available = entries.filter(e => Number(e.data.enabled) > 0)
        const control = entries.filter(e => Number(e.data.enabled) === 0)
        lines.push('', 'Отказы прямого канала без включённого TURN — '
            + ratio(sum(control, 'directFailed'), sum(control, 'direct')) + ', с включённым — '
            + ratio(sum(available, 'directFailed'), sum(available, 'direct')) + '. После отказа при взаимной поддержке допущено — '
            + ratio(sum(admitted, 'recovered'), sum(entries, 'agreedFailed')) + '.')
        const paths = new Set(admitted.flatMap(({ data }) => Object.keys(data).filter(key => routeName.test(key))))
        table(lines, 'Вход по выбранной паре ICE', ['Путь', 'Входов', 'Среднее от запроса места, мс'],
            [...paths].sort().map(path => [path, sum(admitted, path), mean(sum(admitted, path + 'Ms'), sum(admitted, path))]))
    }
    const stages = []
    const access = []
    const turnstile = []
    for (const [label, rows] of [['Входы гостей', entries], ['Итоги заездов', finals]]) {
        if (!rows.length) continue
        stages.push([label, sum(rows, 'direct'), sum(rows, 'agreed'), sum(rows, 'turn'), sum(rows, 'signal'), sum(rows, 'channel'),
            rows === entries ? sum(rows, 'catalog') : '—', rows === entries ? sum(rows, 'denied') : '—'])
        const auto = sum(rows, 'tsAuto')
        const manual = sum(rows, 'tsManual')
        const required = sum(rows, 'tsRequired')
        const failed = sum(rows, 'tsFail')
        const reused = sum(rows, 'tsReuse')
        const checks = auto + manual + required + failed
        if (checks || reused) {
            turnstile.push([label, ratio(auto + manual, checks), auto, manual, required, failed, reused])
        }
        for (const outcome of ['ok', 'quota', 'plan', 'expired', 'http', 'network', 'timeout', 'invalid', 'cancelled', 'disabled']) {
            const total = sum(rows, 'access_' + outcome)
            if (total) access.push([label, outcome, total])
        }
    }
    table(lines, 'Попытки и отказы WebRTC',
        ['Наблюдение', 'Прямых', 'Согласован TURN', 'Попыток TURN', 'Отказ сигнализации', 'Отказ канала', 'Сбой до запроса места', 'Отказ хоста'], stages)
    table(lines, 'Допуск через Turnstile',
        ['Наблюдение', 'Успешных проверок', 'Автоматически', 'Вручную', 'Нужно участие в паузе', 'Ошибки', 'Повторных применений допуска'], turnstile)
    table(lines, 'Загрузка доступа к TURN', ['Наблюдение', 'Результат', 'Запросов'], access)
    lines.push('', 'Входы включают перебор комнат. Итоги и входы пересекаются, их нельзя складывать. Квота учитывается только по явному ответу quota.')
    if (!finals.length) return

    roomRoutes(lines, finals)
    roleSelection(lines, finals)
    const relay = links.filter(row => isTurn(row.path))
    const local = links.filter(row => /^(local|both)-/.test(row.path))
    const hours = sum(finals, 'seconds') / 3600
    const cost = hours ? (sum(local, 'rx') / 1e9 / hours).toFixed(5) : '—'
    lines.push('', 'Смешанные маршруты наблюдались в ' + ratio(count(finals, 'mixed'), finals.length)
        + ' итогов с ICE. Смен пар — ' + sum(finals, 'changes') + '. Доля TURN по времени связей — '
        + ratio(sum(relay, 'ms'), sum(links, 'ms')) + ', по входящим байтам — ' + ratio(sum(relay, 'rx'), sum(links, 'rx')) + '.',
        '', 'Приём через локальный relay — ' + sum(local, 'rx') + ' Б за ' + hours.toFixed(3) + ' чел·ч с ICE. '
        + 'Клиентская оценка — ' + cost + ' ГБ/чел·ч. Показания поставщика сверяются отдельно.')
    table(lines, 'Фактические пути по итогам заездов',
        ['Путь', 'Открыто напрямую / с резервом', 'Установка, мс', 'Время, с', 'Приём, Б', 'RTT, мс', 'Потеря проб', 'Обрывы'],
        groups(links, row => row.path).map(([path, rows]) => {
            const direct = sum(rows, 'directOpened')
            const turn = sum(rows, 'turnOpened')
            return [path, direct + ' / ' + turn, mean(sum(rows, 'connect'), direct + turn), (sum(rows, 'ms') / 1000).toFixed(1),
                sum(rows, 'rx'), mean(sum(rows, 'ping'), sum(rows, 'samples')), ratio(sum(rows, 'lost'), sum(rows, 'sent')), sum(rows, 'drops')]
        }))
    lines.push('', 'local, remote и both отмечают relay на своей, удалённой или обеих сторонах. unknown входит в знаменатель. '
        + 'Время, открытия, RTT и обрывы учитывает меньший слот. Приём и отправленные контрольные пробы считаются по направлениям.')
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
        iceConnections(lines, events)
        relays(lines, events)
        turnix(lines, events)
        table(lines, 'Ошибки подготовки трасс, включая повторные попытки', ['Трасса / этап', 'Ошибки'],
            groups(named(events, 'track_load_error'), e => e.data.track + ' / ' + e.data.stage)
                .map(([label, rows]) => [label, rows.length]).sort((a, b) => b[1] - a[1]))
    }
    return lines.join('\n')
}
