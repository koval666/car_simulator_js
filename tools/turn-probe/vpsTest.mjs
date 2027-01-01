import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { measureChannel } from './vpsChannel.mjs'
import { startTelemetry } from './vpsTelemetry.mjs'

const reports = fileURLToPath(new URL('../../reports/multiplayer/', import.meta.url))
const directions = { rx: 'ПК → VPS', tx: 'VPS → ПК', both: 'в обе стороны' }

function number(value) {
    return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '—'
}

function pair(stage, key) {
    return [stage.rx, stage.tx].map(flow => number(flow?.[key])).join(' / ')
}

function describe(stage) {
    return `${stage.protocol.toUpperCase()} ${directions[stage.direction]}, ${stage.targetMbps} Мбит/с`
}

function summary(report) {
    const profile = report.steady ? 'Встречный UDP 25–40 Мбит/с, по 30 с на ступень'
        : report.limit ? 'До 100 Мбит/с' : report.smoke ? 'Пробный' : 'До 36 Мбит/с'
    const rows = [
        '# Проверка канала VPS',
        '',
        `Начало UTC ${report.startedAt}. ${profile}. ${report.status}.`,
        '',
        'Пары чисел даны в порядке ПК → VPS / VPS → ПК. Цель указана на одно направление. Прочерк означает отсутствие данных.',
        `RTT до нагрузки, медиана ${number(report.baseline?.medianMs)} мс, p95 ${number(report.baseline?.p95Ms)} мс.`,
        '',
        '| Этап | Получено, Мбит/с | Отправлено, Мбит/с | Потери UDP, % | Джиттер UDP, мс | RTT медиана / p95, мс | Рост медианы, мс | Ответы ICMP |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |'
    ]
    for (const stage of report.stages) {
        if (stage.skipped) {
            rows.push(`| ${describe(stage)} | Пропуск из-за потерь UDP ≥ 1% | — | — | — | — | — | — |`)
            continue
        }
        const rtt = stage.rtt
        const delta = Number.isFinite(rtt.medianMs) && Number.isFinite(report.baseline?.medianMs)
            ? rtt.medianMs - report.baseline.medianMs : null
        rows.push(`| ${describe(stage)} | ${pair(stage, 'mbps')} | ${pair(stage, 'senderMbps')} | ${pair(stage, 'lossPercent')} | ${pair(stage, 'jitterMs')} | ${number(rtt.medianMs)} / ${number(rtt.p95Ms)} | ${number(delta)} | ${rtt.received}/${rtt.sent} |`)
    }
    if (report.current) {
        const stage = report.current
        rows.push('', `Последний незавершённый этап — ${describe(stage)}.`)
        for (const direction of ['rx', 'tx']) {
            const flow = stage[direction]
            if (!flow) continue
            const udp = stage.protocol === 'udp'
                ? `, потери ${number(flow.lossPercent)}%, джиттер ${number(flow.jitterMs)} мс` : ''
            rows.push('', `${directions[direction]} — получено ${number(flow.mbps)} Мбит/с, отправлено ${number(flow.senderMbps)} Мбит/с${udp}.`)
        }
    }
    if (report.monitor?.rows.length) {
        const peak = key => {
            const values = report.monitor.rows.map(row => row[key]).filter(Number.isFinite)
            return number(Math.max(...values))
        }
        rows.push('', `Монитор VPS, отсчётов ${report.monitor.rows.length}. Пик CPU ${peak('cpu_pct')}%, вход ${peak('rx_mbps')} Мбит/с, выход ${peak('tx_mbps')} Мбит/с. Интервал 5 с.`)
    }
    rows.push('', ...report.warnings, '', 'Скорость относится ко всему пути от этого ПК до VPS. Замер не определяет гарантированную полосу VPS и не измеряет расход TURN.', '')
    return rows.join('\n')
}

function replaceReport(file) {
    // В Windows при записи пропущенных этапов предыдущий отчёт иногда ещё занят.
    for (let attempt = 0; ; attempt++) {
        try {
            return renameSync(file + '.tmp', file)
        } catch (error) {
            if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
        }
    }
}

function save(base, report) {
    for (const [extension, contents] of [['json', JSON.stringify(report, null, 2)], ['md', summary(report)]]) {
        const file = base + '.' + extension
        writeFileSync(file + '.tmp', contents)
        replaceReport(file)
    }
}

async function run(mode) {
    const smoke = mode === '--smoke'
    const limit = mode === '--limit'
    const steady = mode === '--steady'
    const startedAt = new Date().toISOString()
    const base = join(reports, 'vps-' + startedAt.replace(/[:.]/g, '-'))
    const report = { startedAt, smoke, limit, steady, status: 'В процессе', stages: [], warnings: [] }
    mkdirSync(reports, { recursive: true })
    save(base, report)
    console.log('Отчёт', base + '.md')
    if (steady) console.log('Встречный UDP 25, 30, 35 и 40 Мбит/с на сторону по 30 с. До 975 МБ полезных данных суммарно.')
    if (limit) console.log('До 100 Мбит/с на каждое направление одновременно. Расчётный объём около 913 МБ суммарно.')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    process.on('SIGINT', cancel)
    const timeout = setTimeout(cancel, smoke ? 150000 : 330000)
    let telemetry
    try {
        const iperf = join(process.env.LOCALAPPDATA, 'yaGonka', 'iperf3', 'iperf3.exe')
        if (!existsSync(iperf)) throw new Error('Не найден iperf3.exe в папке yaGonka.')
        console.log('Измеряю задержку без нагрузки. Для остановки нажмите Ctrl+C один раз.')
        const signal = controller.signal
        telemetry = await startTelemetry({ signal })
        report.baseline = telemetry.baseline
        report.telemetryStartedMs = telemetry.startedMs
        signal.throwIfAborted()
        console.log('Проверяю доступ к VPS и отсутствие активных заездов через реле.')
        await measureChannel({
            iperf, signal, smoke, limit, steady,
            onStage(stage) {
                report.current = { ...stage, startedMs: Date.now() }
                console.log(`[${stage.index}/${stage.total}] ${describe(stage)}`)
                save(base, report)
            },
            onFlow(direction, flow) {
                report.current[direction] = flow
                save(base, report)
            },
            onResult(stage) {
                if (stage.skipped) {
                    report.stages.push(stage)
                    save(base, report)
                    console.log(`[${stage.index}/${stage.total}] Пропускаю ${describe(stage)} из-за потерь UDP ≥ 1%.`)
                    return
                }
                const { startedMs } = report.current
                const endedMs = Date.now()
                const rtt = telemetry.rttSince(startedMs, endedMs)
                report.stages.push({ ...stage, startedMs, endedMs, rtt })
                delete report.current
                save(base, report)
                console.log(`  Приём / отправка VPS ${pair(stage, 'mbps')} Мбит/с, RTT ${number(rtt.medianMs)} мс`)
            }
        })
        signal.throwIfAborted()
        report.status = report.stages.some(stage => stage.skipped)
            ? 'Замер завершён с пропусками из-за потерь UDP' : 'Замер завершён'
    } catch (error) {
        report.status = controller.signal.aborted ? 'Замер прерван' : 'Замер не завершён'
        if (!controller.signal.aborted) {
            report.warnings.push(error.code ? 'Не удалось открыть файл или запустить локальную программу.' : error.message)
        }
        process.exitCode = 1
    } finally {
        if (telemetry) {
            console.log('Завершаю сбор показателей.')
            try {
                const { samples, monitor, warnings } = await telemetry.finish({
                    includeNextSample: (limit || steady) && !process.exitCode
                })
                report.samples = samples
                report.monitor = monitor
                report.warnings.push(...warnings)
            } catch {
                report.warnings.push('Не удалось получить итоговые показатели мониторинга.')
            }
        }
        clearTimeout(timeout)
        process.off('SIGINT', cancel)
        report.finishedAt = new Date().toISOString()
        save(base, report)
        console.log(report.status + '.', 'Выполнено этапов', report.stages.filter(stage => !stage.skipped).length)
        for (const warning of report.warnings) console.log(warning)
        console.log('Можно включить VPN и написать в чат. Отчёты уже на диске.')
    }
}

const [mode, ...extra] = process.argv.slice(2)
if (!extra.length && ['--run', '--smoke', '--limit', '--steady'].includes(mode)) {
    run(mode).catch(() => {
        console.error('Не удалось сохранить отчёт. Проверьте права и свободное место. Можно включить VPN.')
        process.exitCode = 1
    })
} else {
    console.log('Без VPN откройте vps-test.cmd (до 36 Мбит/с), vps-100.cmd (до 100 Мбит/с) или vps-steady.cmd (встречный UDP 25–40 Мбит/с). Короткая проверка — node vpsTest.mjs --smoke.')
}
