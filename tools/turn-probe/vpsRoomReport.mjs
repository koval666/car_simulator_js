import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const sessionLimitBps = 250_000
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

export function summarizeVps(samples) {
    const summary = {
        intervals: samples.length,
        peakAllocations: samples.length ? Math.max(...samples.map(sample => sample.allocations)) : null
    }
    for (const field of ['rxMbps', 'txMbps', 'cpuPercent', 'coturnCpuPercent', 'stealPercent', 'ramPercent']) {
        const valid = samples.filter(sample => Number.isFinite(sample[field]))
        const durationMs = valid.reduce((sum, sample) => sum + sample.durationMs, 0)
        const total = valid.reduce((sum, sample) => sum + sample[field] * sample.durationMs, 0)
        summary[field] = {
            count: valid.length,
            average: durationMs ? total / durationMs : null,
            peak: valid.length ? Math.max(...valid.map(sample => sample[field])) : null
        }
    }
    return summary
}

function networkRow(name, summary) {
    const metric = field => {
        const values = summary?.[field]
        if (!values?.count) return '—'
        const percent = field.endsWith('Mbps') ? ' (' + number(100 * values.peak / channelMbps, 1) + '%)' : ''
        const count = values.count < summary.intervals ? ' (' + values.count + ' отсч.)' : ''
        return number(values.average) + ' / ' + number(values.peak) + percent + count
    }
    return [name, summary?.intervals ?? 0, metric('rxMbps'), metric('txMbps'), metric('cpuPercent'),
        metric('coturnCpuPercent'), metric('stealPercent'), metric('ramPercent'),
        number(summary?.peakAllocations, 0)].join(' | ')
}

function peak(value) {
    return Number.isFinite(value) ? number(value, 0) + ' (' + number(100 * value / sessionLimitBps, 1) + '%)' : '—'
}

function roomRow(stage) {
    const { room, progress, size, scenario } = stage
    const sessions = room?.sessions ?? []
    const mean = field => average(sessions.map(session => session[field]).filter(Number.isFinite))
    const sum = field => sessions.reduce((total, session) => total + session[field], 0)
    return [
        size + ' ' + scenario,
        room?.links ?? '—',
        number(room?.peakTotalSendBps * 8 / 1e6),
        number(room?.peakHostSendBps * 8 / 1e6),
        peak(progress?.peakSendBps),
        peak(progress?.peakReceiveBps),
        number(mean('rttMs')),
        number(mean('jitterMs')),
        room ? sum('lost') + ' / ' + sum('sent') : '—',
        room ? sum('queueDrops') : '—',
        room?.skipped ?? '—',
        number(room?.switchedMs, 0)
    ].join(' | ')
}

function markdown(report) {
    const lines = [
        '# Комната WebRTC · ' + (report.local ? 'локально, без TURN' : 'закрытый TURN, UDP'),
        '',
        report.startedAt + ' · Chrome ' + (report.chrome ?? '—'),
        '',
        report.status,
        '',
        'Участники | Пары | Пик всех, Мбит/с | Пик хоста, Мбит/с | ↑ сеанс, Б/с | ↓ сеанс, Б/с | RTT, мс | Джиттер, мс | Не дошло / отправлено | Отказы очереди | Пропуски тактов | Смена хоста, мс',
        '---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:',
        ...report.stages.map(roomRow),
        '',
        'Пики транспорта WebRTC в окнах около секунды. Для комнаты и хоста взята одновременная отправка по всем их связям, для сеанса — наибольший поток в каждом направлении относительно 250 000 Б/с. Накладные расходы TURN и IP не входят.',
        '',
        'RTT и джиттер усреднены по связям с данными. Недоставка игровых пакетов включает задержки и не измеряет потери UDP напрямую. Прочерк означает отсутствие данных.'
    ]
    if (report.routeNote) lines.push('', report.routeNote)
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
            'Этап | Интервалы | RX Мбит/с | TX Мбит/с | CPU VPS % | CPU coturn % | Steal % | RAM % | Пик выделений',
            '---|---:|---:|---:|---:|---:|---:|---:|---:',
            networkRow('Фон', summarizeVps(report.baseline)),
            ...report.stages.map(stage => networkRow(stage.size + ' ' + stage.scenario, stage.vps)))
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

export function createRoomReport(local, pairOnly = false, chrome = false) {
    const startedAt = new Date().toISOString()
    const prefix = local ? 'local-room-' : pairOnly ? 'vps-pair-' : 'vps-room-'
    const path = join(directory, prefix + startedAt.replace(/[:.]/g, '-'))
    const report = { startedAt, local, status: 'Подготовка', baseline: [], stages: [] }
    if (chrome) report.routeNote = 'Режим --chrome. Маршрут через VPN не проверяется.'
    mkdirSync(directory, { recursive: true })

    function save() {
        replaceFile(path + '.json', JSON.stringify(report, null, 2) + '\n')
        replaceFile(path + '.md', markdown(report))
    }

    save()
    console.log('Отчёт', path + '.md')
    return { report, save }
}
