import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { udpFields } from './vpsPrivate.mjs'

export const sessionLimitBps = 250_000
export const loadObservationNote = 'До первой выдачи TURN действуют проверки простоя и порог CPU 80%. ' +
    'Затем в закрытом режиме observe CPU, RX, TX и сигнал blocked только регистрируются. ' +
    'При заполнении памяти от 90% или потере мониторинга замер останавливается.'
const channelMbps = 35
const directory = join(import.meta.dirname, '../../reports/multiplayer')

function average(values) {
    if (!values.length) return null
    return values.reduce((sum, value) => sum + value, 0) / values.length
}

function number(value, places = 2) {
    return Number.isFinite(value) ? value.toFixed(places).replace('.', ',') : '—'
}

export function roomVpsIntervals(samples, room) {
    const endMs = room.startedAtMs + room.elapsedMs
    return samples.filter(sample => sample.durationMs >= 1000 && sample.durationMs < 1100
        && sample.earliestStartMs >= room.startedAtMs && sample.latestEndMs <= endMs)
}

function summarizeUdp(samples) {
    const valid = samples.filter(sample => sample.udp != null)
    const totals = { count: valid.length }
    for (const field of udpFields) {
        totals[field] = valid.length ? valid.reduce((sum, sample) => sum + sample.udp[field], 0) : null
    }
    return totals
}

export function summarizeVps(samples, observeCpu = false) {
    const summary = {
        intervals: samples.length,
        udp: summarizeUdp(samples),
        peakAllocations: samples.length ? Math.max(...samples.map(sample => sample.allocations)) : null
    }
    for (const field of ['rxMbps', 'txMbps', 'cpuPercent', 'coturnCpuPercent', 'stealPercent', 'ramPercent', 'coturnRssMiB']) {
        const valid = samples.filter(sample => Number.isFinite(sample[field]))
        const durationMs = valid.reduce((sum, sample) => sum + sample.durationMs, 0)
        const total = valid.reduce((sum, sample) => sum + sample[field] * sample.durationMs, 0)
        summary[field] = {
            count: valid.length,
            average: durationMs ? total / durationMs : null,
            peak: valid.length ? Math.max(...valid.map(sample => sample[field])) : null
        }
        if (observeCpu && field === 'cpuPercent') {
            for (const threshold of [80, 90, 95]) {
                summary[field]['atLeast' + threshold] = valid.filter(sample => sample.cpuPercent >= threshold).length
            }
        }
    }
    return summary
}

const nodeCount = 3
const parallelRoomSize = 16
const roomLinks = roomPairCount(parallelRoomSize)

function requiredAllocations(roomCount) {
    return roomCount * roomLinks * 2
}

function parallelRoomRequirements({ seconds, roomCount }) {
    return { overlapMs: seconds * 1000 - 500, intervals: seconds - 5, allocations: requiredAllocations(roomCount) }
}

function roomResults(stage) {
    return Array.from({ length: stage.roomCount }, (_, index) => stage.rooms[index] ?? stage.roomProgress?.[index])
}

export function roomPairCount(size) {
    return size === 2 ? 1 : size * nodeCount - 6
}

export function hasRoomTraffic(room, stage, local) {
    const hostOnly = stage.reserveRates === 'host-only'
    const pairs = roomPairCount(stage.size)
    if (!room || room.size !== stage.size || room.scenario !== stage.scenario
        || room.relay !== !local || room.links !== pairs || room.sessions?.length !== pairs * 2) return false
    if (hostOnly && (room.reserveRates !== 'host-only' || room.reserveHz !== 0
        || room.host !== (stage.scenario === 'handover' ? 1 : 0)
        || room.reserveStats?.sent !== 0 || room.reserveStats.accepted !== 0)) return false

    const directions = new Set()
    for (const session of room.sessions) {
        const { id, peer, avgSendBps, avgReceiveBps } = session
        if (![id, peer].every(player => Number.isInteger(player) && player >= 0 && player < room.size)
            || id === peer || Math.min(id, peer) >= nodeCount) return false
        if (session.localType !== (local ? 'host' : 'relay')
            || !Number.isFinite(avgSendBps) || avgSendBps < 0
            || !Number.isFinite(avgReceiveBps) || avgReceiveBps < 0) return false

        const active = id === 0 || peer === 0 || id === room.host || peer === room.host
        if ((!hostOnly || active) && !(avgSendBps > 0 && avgReceiveBps > 0)) return false
        if (hostOnly) {
            if (!(session.transportChecks >= 2)) return false
            if (active) {
                if (!(session.sent > 0 && session.received > 0 && session.accepted > 0)) return false
            } else if (session.sent !== 0 || session.received !== 0 || session.accepted !== 0) return false
        } else if ((id < nodeCount || peer === room.host) && !(session.accepted > 0)) return false
        directions.add(id * room.size + peer)
    }
    return directions.size === room.sessions.length
}

function commonWindow(rooms) {
    if (!rooms.every(room => Number.isFinite(room?.startedAtMs) && Number.isFinite(room.elapsedMs))) {
        return null
    }
    const startedAtMs = Math.max(...rooms.map(room => room.startedAtMs))
    const endMs = Math.min(...rooms.map(room => room.startedAtMs + room.elapsedMs))
    return { startedAtMs, elapsedMs: Math.max(0, endMs - startedAtMs) }
}

function parallelRoomMetrics(stage, local) {
    const overlap = commonWindow(roomResults(stage))
    if (local || !overlap) return { overlap }

    const intervals = roomVpsIntervals(stage.samples, overlap)
    const vps = summarizeVps(intervals, true)
    const required = parallelRoomRequirements(stage)
    vps.minAllocations = intervals.length ? Math.min(...intervals.map(sample => sample.allocations)) : null
    vps.activeIntervals = intervals.filter(sample => sample.allocations >= required.allocations
        && sample.rxMbps > 0 && sample.txMbps > 0
        && Number.isFinite(sample.cpuPercent) && Number.isFinite(sample.coturnCpuPercent)
        && Number.isFinite(sample.stealPercent)).length
    return { overlap, vps }
}

export function summarizeRooms(stage, local) {
    for (let index = 0; index < stage.roomCount; index++) {
        if (stage.size !== parallelRoomSize || !hasRoomTraffic(stage.rooms[index], stage, local)) {
            return `В комнате №${index + 1} не подтверждены готовность всех ${roomLinks} связей и обмен по игровым маршрутам.`
        }
    }
    const metrics = parallelRoomMetrics(stage, local)
    const required = parallelRoomRequirements(stage)
    if (!(metrics.overlap?.elapsedMs >= required.overlapMs)) {
        return `Общее игровое окно всех комнат короче ${number(required.overlapMs / 1000, 1)} с.`
    }
    if (!local && (metrics.vps.activeIntervals < required.intervals
        || metrics.vps.activeIntervals !== metrics.vps.intervals)) {
        return `Нужно от ${required.intervals} полных интервалов всех комнат с показателями CPU, coturn, steal, ` +
            `двусторонним трафиком и минимумом в ${required.allocations} выделений в каждом.`
    }

    Object.assign(stage, metrics)
    delete stage.roomProgress
    delete stage.partial
}

function udpRow(stage) {
    const summary = stage.vps ?? stage.partial?.vps
    const udp = summary?.udp
    const coverage = summary ? (udp?.count ?? 0) + ' / ' + summary.intervals : '—'
    return [stageName(stage), coverage, ...udpFields.map(field => number(udp?.[field], 0))].join(' | ')
}

function networkRow(name, summary) {
    const metric = field => {
        const values = summary?.[field]
        if (!values?.count) return '—'
        const percent = field.endsWith('Mbps') ? ' (' + number(100 * values.peak / channelMbps, 1) + '%)' : ''
        const count = values.count < summary.intervals ? ' (' + values.count + ' отсч.)' : ''
        return number(values.average) + ' / ' + number(values.peak) + percent + count
    }
    const allocations = Number.isFinite(summary?.minAllocations)
        ? summary.minAllocations + '–' + summary.peakAllocations : number(summary?.peakAllocations, 0)
    return [name, summary?.intervals ?? 0, metric('rxMbps'), metric('txMbps'), metric('cpuPercent'),
        metric('coturnCpuPercent'), metric('stealPercent'), metric('ramPercent'), metric('coturnRssMiB'),
        allocations].join(' | ')
}

function peak(value) {
    return Number.isFinite(value) ? number(value, 0) + ' (' + number(100 * value / sessionLimitBps, 1) + '%)' : '—'
}

function roomRow(stage, name = stageName(stage)) {
    const { room, progress } = stage
    const sessions = room?.sessions ?? []
    const mean = field => average(sessions.map(session => session[field]).filter(Number.isFinite))
    const sum = field => sessions.reduce((total, session) => total + session[field], 0)
    return [
        name,
        room?.links ?? '—',
        number(room?.peakTotalSendBps * 8 / 1e6),
        number(room?.peakHostSendBps * 8 / 1e6),
        peak(progress?.peakSendBps),
        peak(progress?.peakReceiveBps),
        number(mean('rttMs')),
        number(mean('jitterMs')),
        sessions.length ? sum('lost') + ' / ' + sum('sent') : '—',
        sessions.length ? sum('queueDrops') : '—',
        room?.skipped ?? '—',
        number(room?.switchedMs, 0)
    ].join(' | ')
}

function stageName(stage) {
    if (!stage.rooms) return stage.size + ' ' + stage.scenario
    return stage.roomCount + ' × ' + stage.size + ' ' + stage.scenario + (stage.overlap ? '' : ' (частично)')
}

function roomRows(stage) {
    if (!stage.rooms) return [roomRow(stage)]
    return roomResults(stage).map((room, index) => {
        const sessions = room?.sessions ?? []
        const progress = sessions.length ? {
            peakSendBps: Math.max(...sessions.map(session => session.peakSendBps)),
            peakReceiveBps: Math.max(...sessions.map(session => session.peakReceiveBps))
        } : room
        return roomRow({ room, progress }, stageName(stage) + ' №' + (index + 1))
    })
}

function deliveryRow(name, details, direction, label) {
    const { intervals, drainMs } = details
    const sum = field => intervals.every(interval => Number.isFinite(interval[direction][field]))
        ? intervals.reduce((total, interval) => total + interval[direction][field], 0) : '—'
    const worst = intervals.reduce((peak, interval) => interval[direction].lost > peak[direction].lost ? interval : peak)
    const missed = worst[direction].lost
    const window = missed ? number(worst.startMs / 1000, 3) + '–' + number(worst.endMs / 1000, 3) : '—'
    return [name, label, sum('sent'), sum('lost'), sum('over100Ms'), sum('afterDrain'),
        number(drainMs, 0), window, missed].join(' | ')
}

function deliveryDetails(stages) {
    const rows = []
    for (const stage of stages) {
        const rooms = stage.rooms ? roomResults(stage) : [stage.room]
        for (const [index, room] of rooms.entries()) {
            const details = room?.deliveryDetails
            if (!details?.intervals?.length) continue
            const name = stageName(stage) + (stage.rooms ? ' №' + (index + 1) : '')
            rows.push(deliveryRow(name, details, 'toHost', 'К хосту'),
                deliveryRow(name, details, 'fromHost', 'От хоста'))
        }
    }
    if (!rows.length) return []
    return [
        '', '## Доставка сообщений по направлениям', '',
        'Этап и комната | Направление | Отправлено | Не дошло к срезу | Задержка > 100 мс | Дошло позже | Доп. ожидание, мс | Худший интервал отправки, с | Не дошло в нём',
        '---|---|---:|---:|---:|---:|---:|---:|---:',
        ...rows,
        '',
        'Сообщения, полученные за дополнительное время ожидания, уже входят в число недоставленных к срезу. ' +
        'Интервалы отправки отсчитываются от старта комнаты. При одинаковом максимуме пропусков показан первый интервал.'
    ]
}

function parallelRoomDetails(report) {
    const lines = [
        '', '## Одновременная работа комнат', '',
        `Плановая нагрузка — ${report.roomCount} × ${parallelRoomSize} игроков, ` +
        `всего ${report.roomCount * parallelRoomSize} участников и ${report.roomCount * roomLinks} связей. ` +
        `Для завершения этапа нужны ${roomLinks} связи в каждой комнате. Допустимое сокращение общего окна — 0,5 с от заданной длительности. ` +
        'Показатели WebRTC относятся к собственному окну каждой комнаты. Пики комнат не суммируются.',
        '', 'Этап | Общее окно, с | Комната | Игра, с | Средняя отправка, Мбит/с | Средний приём, Мбит/с | Доставлено пакетов',
        '---|---:|---:|---:|---:|---:|---:'
    ]
    for (const stage of report.stages) {
        if (!stage.rooms) continue
        const overlap = stage.overlap ?? stage.partial?.overlap
        for (const [index, room] of roomResults(stage).entries()) {
            const sum = field => room?.sessions?.reduce((total, session) => total + session[field], 0)
            lines.push([stageName(stage), number(overlap?.elapsedMs / 1000, 3), index + 1,
                number(room?.elapsedMs / 1000, 3), number(sum('avgSendBps') * 8 / 1e6),
                number(sum('avgReceiveBps') * 8 / 1e6), number(sum('received'), 0)].join(' | '))
        }
    }
    lines.push('', 'В частичных этапах показаны последние доступные данные. Пакеты в пути могут ещё не учитываться как доставленные.')
    if (!report.local) {
        lines.push('', 'Учтены только интервалы VPS внутри пересечения игровых окон всех комнат. ' +
            'Допустимо потерять до 5 интервалов от заданного числа секунд. В каждом нужны данные CPU, coturn и steal, ' +
            `ненулевые RX и TX и не менее ${report.requiredAllocations} выделений. ` +
            'Диапазон выделений включает возможный остаток от предыдущего этапа.')
    }
    return lines
}

function cpuObservations(stages) {
    const lines = [
        '', '## Наблюдение за CPU VPS', '',
        'Учитываются только полные игровые интервалы. Отсчёт входит во все достигнутые пороги.',
        '', 'Этап | Отсчёты CPU | ≥ 80% | ≥ 90% | ≥ 95%',
        '---|---:|---:|---:|---:'
    ]
    for (const stage of stages) {
        const cpu = (stage.vps ?? stage.partial?.vps)?.cpuPercent
        const counts = cpu?.count ? [cpu.atLeast80, cpu.atLeast90, cpu.atLeast95] : ['—', '—', '—']
        lines.push([stageName(stage), cpu?.count ?? 0, ...counts].join(' | '))
    }
    return lines
}

function hostOnlyDetails(report) {
    const lines = [
        '', '## Отправка только действующему хосту · 60/0/0 Гц', '',
        'Все участники, кроме хоста, отправляют ему снимки на каждом такте. ' +
        'Обычные игроки и оба резерва получают от него рассылку с одинаковыми правилами приоритета. ' +
        'На резервных связях поддерживаются ICE и открытые каналы WebRTC без прямых копий состояний.',
        '', 'Этап | Связи с игрой / в резерве | Проверок на сторону, мин. | Сообщений/с | Прямых копий резервам',
        '---|---:|---:|---:|---:'
    ]
    const delays = [
        '', '### Задержка пересылки через хоста', '',
        'Этап | Адресаты | Снимки | Среднее, мс | p50, мс | p95, мс | p99, мс | Макс., мс',
        '---|---|---:|---:|---:|---:|---:|---:'
    ]
    for (const stage of report.stages) {
        const rooms = stage.rooms ? roomResults(stage) : [stage.room]
        for (const [index, room] of rooms.entries()) {
            if (!room?.sessions?.length || !room.elapsedMs) continue
            const name = stageName(stage) + (stage.rooms ? ' №' + (index + 1) : '')
            const active = room.sessions.filter(session => session.sent > 0 || session.received > 0).length / 2
            const checks = Math.min(...room.sessions.map(session => session.transportChecks))
            const sent = room.sessions.reduce((sum, session) => sum + session.sent, 0)
            lines.push([name, active + ' / ' + (room.links - active), checks,
                number(1000 * sent / room.elapsedMs), room.reserveStats?.sent ?? '—'].join(' | '))
            for (const [group, label] of [['players', 'Игроки'], ['backups', 'Резервы']]) {
                const stats = room.forwardDelay?.[group]
                if (!stats?.count) continue
                delays.push([name, label, stats.count, number(stats.meanMs), number(stats.p50Ms),
                    number(stats.p95Ms), number(stats.p99Ms), number(stats.maxMs)].join(' | '))
            }
        }
    }
    lines.push('', 'Связь с игровым обменом хотя бы в одной фазе учтена один раз. ' +
        'При смене хоста меняется состав активных связей. На каждом замере для всех сторон проверены ICE, ' +
        'каналы и ненулевые накопленные счётчики обмена. Для резерва допустим нулевой прирост за окно.',
        ...delays, '', 'Для принятых снимков других участников измерено время от начала исходного такта ' +
        'до приёма адресатом через хоста по часам одной страницы Chrome. Включено ожидание рассылки. ' +
        'Собственные снимки хоста исключены. Задержка вывода на экран не учитывается.')
    return lines
}

function reserveDetails(report) {
    const lines = [
        '', '## Прямые отправки резервным хостам', '',
        report.reserveRates === 'adaptive'
            ? 'Эксперимент на стенде. Вблизи и без свежей позиции резерва — 60 Гц, на средней дистанции — 30 Гц, вдали — ' + report.reserveHz + ' Гц.'
            : 'Штатный режим стенда. Отправка резервам на каждом такте, 60 Гц.',
        '', 'Этап | Все отправки/с | Из них резервам/с | Принято резервами | Интервалы | Дольше 250 мс | Макс. интервал, мс | Устаревания | Макс. возраст, мс | Возвраты к 60 Гц',
        '---|---:|---:|---:|---:|---:|---:|---:|---:|---:'
    ]
    for (const stage of report.stages) {
        const rooms = stage.rooms ? roomResults(stage) : [stage.room]
        for (const [index, room] of rooms.entries()) {
            const stats = room?.reserveStats
            if (!stats || !room.elapsedMs || stage.size === 2) continue
            const sent = room.sessions.reduce((total, session) => total + session.sent, 0)
            lines.push([
                stageName(stage) + (stage.rooms ? ' №' + (index + 1) : ''),
                number(1000 * sent / room.elapsedMs), number(1000 * stats.sent / room.elapsedMs),
                stats.accepted, stats.intervals, stats.over250Ms, number(stats.maxIntervalMs),
                stats.staleGaps, number(stats.maxAgeMs), stats.fallbacks
            ].join(' | '))
        }
    }
    lines.push('',
        'Учтены игровые сообщения за время этапа. Столбцы по резервам исключают оба направления текущего хоста. ' +
        'Интервалы измерены между принятыми снимками одного направления без перехода через смену хоста. ' +
        'Устаревание означает, что к приёму следующего снимка от создания предыдущего прошло больше 250 мс. ' +
        'Возвраты к 60 Гц считаются при устаревании позиции резерва у отправителя.')
    return lines
}

function handoverDetails(stage) {
    const recovery = stage.room?.handover ?? stage.progress?.handover
    if (!recovery) return ['', 'Восстановление после смены хоста пока не измерено.']
    function delay(values) {
        const count = values.filter(Number.isFinite).length
        return count === values.length ? number(Math.max(...values)) + ' мс'
            : 'неполное восстановление, получили ' + count + ' из ' + values.length
    }
    return [
        '', '## Восстановление после смены хоста', '',
        'Первое новое состояние у всех обычных игроков — ' + delay(recovery.firstStateMs) + '. ' +
        'Первое новое состояние другого игрока, пересланное новым хостом, — ' + delay(recovery.firstForwardMs) + '.',
        ...(recovery.backupIds ? [
            '', 'Первое новое состояние у всех резервов — ' + delay(recovery.firstBackupStateMs) + '. ' +
            'Первое пересланное состояние у всех резервов — ' + delay(recovery.firstBackupForwardMs) + '.'
        ] : []),
        '', 'Отсчёт начинается при программном переключении. Для каждого получателя учитывается первый принятый снимок, ' +
        'созданный с такта переключения. Для каждой группы указана максимальная задержка. ' +
        'Выборы хоста и восстановление полного состава машин не измеряются.'
    ]
}

function tlsDetails(stage) {
    const { room, samples, tlsReleased } = stage
    const ports = room?.tlsRelayPorts
    const intervals = room ? roomVpsIntervals(samples, room) : []
    const peakValue = field => intervals.length ? Math.max(...intervals.map(sample => sample[field])) : null
    return [
        '', '## Одна пара через TURN TLS 443', '',
        'Уникальные локальные relay-порты Chrome по icecandidate / getStats / объединению — ' +
            [ports?.events, ports?.stats, ports?.total].map(value => value ?? '—').join(' / ') +
            '. Выбрано портов за время обмена — ' + (ports?.selected ?? '—') + '.',
        '',
        'Пики в полных интервалах. Занято UDP-портов coturn — ' + (peakValue('allocations') ?? '—') +
            ', соединений TLS HAProxy — ' + (peakValue('tlsConnections') ?? '—') +
            ', открыто с начала замера — ' + (samples.at(-1)?.tlsStarted ?? '—') + '. ' +
            'Вход / выход TLS в HAProxy, Мбит/с — ' + number(peakValue('tlsRxMbps'), 3) +
            ' / ' + number(peakValue('tlsTxMbps'), 3) + '.',
        '',
        'Освобождение портов и соединений после закрытия пары — ' +
            (tlsReleased === undefined ? 'ожидается' : tlsReleased ? 'подтверждено' : 'не подтверждено') + '.'
    ]
}

function markdown(report) {
    const lines = [
        (report.roomCount > 1 ? `# ${report.roomCount} комнаты WebRTC · ` : '# Комната WebRTC · ') +
            (report.local ? 'локально, без TURN' : report.tls ? 'закрытый TURN, TLS 443' : 'закрытый TURN, UDP'),
        '',
        report.startedAt + ' · Chrome ' + (report.chrome ?? '—') +
            (report.shortScenario ? ' · Сценарий после пары — ' + report.shortScenario : ''),
        '',
        report.status,
        '',
        'Участники | Пары | Пик всех, Мбит/с | Пик хоста, Мбит/с | ↑ сеанс, Б/с | ↓ сеанс, Б/с | RTT, мс | Джиттер, мс | Не дошло / отправлено | Отказы очереди | Пропуски тактов | Смена хоста, мс',
        '---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:',
        ...report.stages.flatMap(roomRows),
        '',
        'Пики транспорта WebRTC в окнах около секунды. Для комнаты и хоста взята одновременная отправка по всем их связям, для сеанса — наибольший поток в каждом направлении относительно 250 000 Б/с. Накладные расходы TURN и IP не входят.',
        '',
        'RTT и джиттер усреднены по связям с данными. Недоставка игровых пакетов включает задержки и не измеряет потери транспорта напрямую. Прочерк означает отсутствие данных.'
    ]
    if (report.routeNote) lines.push('', report.routeNote)
    if (report.release?.length) {
        lines.push('', 'После завершения нагрузки, время UTC | Выделения TURN | RAM %', '---|---:|---:',
            ...report.release.map(row => [new Date(row.timestamp * 1000).toISOString(), row.allocations,
                number(row.ramPercent)].join(' | ')))
    }
    if (report.observeBandwidth) lines.push('', loadObservationNote)
    if (report.tls && report.stages.length) lines.push(...tlsDetails(report.stages[0]))
    if (report.reserveRates === 'host-only') lines.push(...hostOnlyDetails(report))
    else if (report.stages.some(stage => stage.size > 2)) lines.push(...reserveDetails(report))
    const handover = report.stages.find(stage => stage.scenario === 'handover')
    if (handover) lines.push(...handoverDetails(handover))
    if (report.roomCount > 1) lines.push(...parallelRoomDetails(report))
    lines.push(...deliveryDetails(report.stages))
    if (report.route === null) {
        lines.push('', 'Маршрут Chrome через счётчики не подтверждён. Для продолжения нужны данные обоих адаптеров и первой пары.')
    } else if (report.route) {
        const { direct, vpn, physical, webrtc } = report.route
        lines.push('',
            '## Маршрут Chrome при первой паре',
            '',
            direct ? 'Счётчики согласуются с обходом AmneziaVPN.' : 'Обход AmneziaVPN не подтверждён.',
            '',
            'Источник | Отправлено, Б | Принято, Б',
            '---|---:|---:',
            `WebRTC, оценка | ${webrtc.sent} | ${webrtc.received}`,
            `Физический адаптер | ${physical.sent} | ${physical.received}`,
            `AmneziaVPN | ${vpn.sent} | ${vpn.received}`,
            '',
            'Оценка WebRTC равна сумме средних скоростей двух сторон, умноженной на длительность игрового окна. ' +
            'В каждом направлении нужно более 200 000 Б WebRTC, менее 20% этого объёма на VPN и не менее 90% на физическом адаптере. ' +
            'Счётчики интерфейсов включают фоновый трафик.')
    }
    if (!report.local) {
        lines.push('',
            '## VPS',
            '',
            'Для каждого этапа взяты полные интервалы от 1,00 до 1,10 с (верхняя граница исключена) внутри игрового окна Chrome с учётом неопределённости часов при выдаче TURN. Фон измерен до первой выдачи.',
            '',
            'Среднее взвешено по длительности интервалов. После косой черты указан пик. При неполных данных указано число доступных отсчётов. Прочерк означает отсутствие данных.',
            '',
            'RX и TX включают все службы интерфейса. Доли пиков рассчитаны от 35 Мбит/с в каждую сторону. CPU VPS включает steal. CPU coturn и steal указаны в процентах общего процессорного времени VPS.',
            '',
            'Этап | Интервалы | RX Мбит/с | TX Мбит/с | CPU VPS % | CPU coturn % | Steal % | RAM % | RSS coturn МиБ | ' +
                (report.roomCount > 1 ? 'Выделения, пик или мин–макс' : 'Пик выделений'),
            '---|---:|---:|---:|---:|---:|---:|---:|---:|---:',
            networkRow('Фон', summarizeVps(report.baseline)),
            ...report.stages.map(stage => networkRow(stageName(stage), stage.vps ?? stage.partial?.vps)))
        lines.push('',
            '### UDP на VPS за игровое окно',
            '',
            'Суммы изменений счётчиков IPv4 из `/proc/net/snmp` по всем службам VPS, включая фон. ' +
            'Для параллельных комнат учитывается только общее игровое окно. Указано число интервалов с данными UDP из всех полных интервалов.',
            '',
            'Ошибки UDP учитываются отдельно от потерь на интерфейсе и недоставки игровых пакетов. ' +
            'RcvbufErrors входит в InErrors. Складывать их нельзя.',
            '',
            'Этап | Интервалы с UDP / всего | ' + udpFields.join(' | '),
            '---|---:|---:|---:|---:|---:|---:|---:',
            ...report.stages.map(udpRow))
        if (report.observeCpu) lines.push(...cpuObservations(report.stages))
    }
    return lines.join('\n') + '\n'
}

export function replaceFile(path, content) {
    const temp = path + '.tmp'
    writeFileSync(temp, content)
    // В Windows предыдущая версия отчёта может быть ещё занята при чтении.
    for (let attempt = 0; ; attempt++) {
        try {
            renameSync(temp, path)
            return
        } catch (error) {
            if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
        }
    }
}

export function createRoomReport(local, pairOnly = false, chrome = false, roomCount = 1, reserveHz = 60, tls = false) {
    const startedAt = new Date().toISOString()
    const countName = { 2: 'two', 3: 'three', 4: 'four' }[roomCount]
    const prefix = roomCount > 1 ? `${local ? 'local' : 'vps'}-${countName}-rooms-`
        : local ? 'local-room-' : tls ? 'vps-tls-pair-' : pairOnly ? 'vps-pair-' : 'vps-room-'
    const path = join(directory, prefix + startedAt.replace(/[:.]/g, '-'))
    const reserveRates = reserveHz === 0 ? 'host-only' : reserveHz === 60 ? 'full' : 'adaptive'
    const report = { startedAt, local, roomCount, reserveRates, reserveHz, status: 'Подготовка', baseline: [], stages: [] }
    if (roomCount === 2) report.twoRooms = true
    if (roomCount > 1 && !local) report.requiredAllocations = requiredAllocations(roomCount)
    if (tls) report.tls = true
    if (chrome && !local) {
        report.observeCpu = true
        report.observeBandwidth = true
        report.routeNote = `Режим --chrome${tls ? ' --tls' : ''}. Маршрут через VPN не проверяется.`
    }
    mkdirSync(directory, { recursive: true })

    function save() {
        const stage = report.stages.at(-1)
        if (stage?.rooms && !stage.overlap) stage.partial = parallelRoomMetrics(stage, local)
        replaceFile(path + '.json', JSON.stringify(report, null, 2) + '\n')
        replaceFile(path + '.md', markdown(report))
    }

    save()
    console.log('Отчёт', path + '.md')
    return { report, save }
}
