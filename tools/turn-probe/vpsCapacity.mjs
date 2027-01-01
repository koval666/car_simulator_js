import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { bundleProbe, launchChrome, openProbe } from './vpsBrowser.mjs'
import { replaceFile } from './vpsRoomReport.mjs'

const root = resolve(import.meta.dirname, '../..')
const directory = resolve(root, 'reports/multiplayer')

function summarize(report) {
    const { samples, chrome, local, targetMbps } = report
    const minimumMbps = targetMbps * 99 / 100
    const end = chrome?.finishedAtMs ?? chrome?.startedAtMs + (chrome?.windows?.length ?? 0) * 1000
    const full = samples.filter(s => s.durationMs >= 1000 && s.durationMs < 1100
        && s.earliestStartMs >= chrome?.startedAtMs && s.latestEndMs <= end)
    const both = full.filter(s => s.rxMbps >= targetMbps && s.txMbps >= targetMbps)
    const duration = full.reduce((sum, s) => sum + s.durationMs, 0)
    const average = field => full.reduce((sum, s) => sum + s[field] * s.durationMs, 0) / duration
    function peak(field) {
        const values = samples.map(sample => sample[field]).filter(Number.isFinite)
        return values.length ? Math.max(...values) : null
    }

    function cpuThreshold(percent) {
        const reached = samples.filter(sample => sample.cpuPercent >= percent)
        const firstAt = reached.length ? new Date(reached[0].timestampMs).toISOString() : null
        return { count: reached.length, firstAt }
    }

    const lossPercent = chrome?.sentPackets && chrome.lostPackets != null
        ? 100 * chrome.lostPackets / chrome.sentPackets : null
    const delivered = chrome?.verifiedEndpoints === 48 && chrome.activeEndpoints === 48
        && chrome.windows?.length === 30 && chrome.sentMbps >= minimumMbps && chrome.receivedMbps >= minimumMbps
        && lossPercent != null && lossPercent < 1
    return {
        lossPercent, delivered, minimumMbps,
        fullSeconds: full.length, bothAtTarget: both.length,
        bothPercent: full.length ? 100 * both.length / full.length : null,
        rxMbps: full.length ? average('rxMbps') : null,
        txMbps: full.length ? average('txMbps') : null,
        minRxMbps: full.length ? Math.min(...full.map(s => s.rxMbps)) : null,
        minTxMbps: full.length ? Math.min(...full.map(s => s.txMbps)) : null,
        peakCpuPercent: peak('cpuPercent'), peakRamPercent: peak('ramPercent'),
        peakCoturnCpuPercent: peak('coturnCpuPercent'), peakStealPercent: peak('stealPercent'),
        cpuAt80: cpuThreshold(80), cpuAt95: cpuThreshold(95),
        peakRxMbps: peak('rxMbps'), peakTxMbps: peak('txMbps'),
        blockedSamples: samples.filter(s => s.blocked).length,
        interfaceLosses: samples.reduce((n, s) => n + s.rxDrops + s.txDrops + s.rxErrors + s.txErrors, 0),
        sustained: local || !report.completed ? null : report.cleanup && delivered
            && full.length >= 28 && both.length === full.length && full.every(s => s.allocations === 48)
    }
}

function format(value) {
    return Number.isFinite(value) ? value.toFixed(3) : '—'
}

function markdown(report) {
    const { local, status, chrome, summary: s, targetMbps, observeCpu } = report
    const lines = [
        `# Chrome · ${targetMbps} Мбит/с на входе и выходе`,
        '',
        local ? 'Локальный WebRTC без VPS и TURN.' : 'Закрытый coturn по UDP. Маршрут через VPN не проверялся.',
        '',
        status,
        '',
        `Начало ${report.startedAt}, конец ${report.finishedAt ?? '—'}. Chrome ${report.version ?? '—'}.`,
        `Завершение временных процессов ${report.cleanup == null ? 'ожидается' : report.cleanup ? 'подтверждено' : 'не подтверждено'}.`,
        '',
        '## Полезные данные Chrome',
        '',
        '24 пары, 5 с прогрева, 30 с измерения. Потери учитывают ещё 2 с на доставку.',
        '',
        `Окон ${chrome?.windows?.length ?? 0} из 30. Активных сторон ${chrome?.activeEndpoints ?? '—'} из 48.`,
        `Отправка / приём, Мбит/с в среднем ${format(chrome?.sentMbps)} / ${format(chrome?.receivedMbps)}, минимум за секунду ${format(chrome?.minSentMbps)} / ${format(chrome?.minReceivedMbps)}.`,
        `Потеряно ${chrome?.lostPackets ?? '—'} из ${chrome?.sentPackets ?? '—'} пакетов (${format(s.lossPercent)}%). Пропущено при отправке ${chrome?.skippedPackets ?? '—'}, доставлено после окна ${chrome?.latePackets ?? '—'}.`,
        `RTT WebRTC, мс p50 / p95 / макс. ${format(chrome?.rttMs?.p50)} / ${format(chrome?.rttMs?.p95)} / ${format(chrome?.rttMs?.max)}. Для каналов данных нет метрики джиттера RTP.`
    ]
    if (!local) {
        const percent = value => Number.isFinite(value) ? format(value) + '%' : 'неизвестно'
        const threshold = ({ count, firstAt }) => count ? `${count}, впервые ${firstAt}` : '0'
        lines.push('', '## Интерфейс VPS', '',
            'Учитываются все службы интерфейса. Полные секундные интервалы (1,00–1,10 с) целиком внутри окна Chrome с учётом неопределённости часов при выдаче TURN.',
            '',
            `RX и TX одновременно ≥${targetMbps} Мбит/с в ${s.bothAtTarget} из ${s.fullSeconds} интервалов (${format(s.bothPercent)}%).`,
            `RX / TX в среднем ${format(s.rxMbps)} / ${format(s.txMbps)} Мбит/с, минимум ${format(s.minRxMbps)} / ${format(s.minTxMbps)} Мбит/с.`,
            `Пики за весь запуск RX / TX ${format(s.peakRxMbps)} / ${format(s.peakTxMbps)} Мбит/с, CPU ${format(s.peakCpuPercent)}%, RAM ${format(s.peakRamPercent)}%.`,
            `Пиковая загрузка CPU процессом coturn ${percent(s.peakCoturnCpuPercent)}, пик steal ${percent(s.peakStealPercent)}.`,
            observeCpu ? 'CPU до выдачи ограничен порогом 80%. Под нагрузкой превышение CPU только регистрируется.'
                : 'При загрузке CPU от 80% замер останавливается.',
            `Отсчётов CPU VPS ≥80% — ${threshold(s.cpuAt80)}. Отсчётов ≥95% — ${threshold(s.cpuAt95)}. Время получения на ПК в UTC.`,
            `Ошибок и отбросов интерфейса ${s.interfaceLosses}. Отсчётов с сигналом blocked в observe ${s.blockedSamples}.`,
            '',
            `Критерий устойчивости требует минимум 28 полных интервалов, во всех RX и TX от ${targetMbps} Мбит/с и 48 выделений. В Chrome все 48 сторон активны, средняя отправка и доставка от ${format(s.minimumMbps)} Мбит/с, потери ниже 1%.`)
    }
    return lines.join('\n') + '\n'
}

function save(path, report) {
    report.summary = summarize(report)
    replaceFile(path + '.json', JSON.stringify(report, null, 2) + '\n')
    replaceFile(path + '.md', markdown(report))
}

async function run(local, targetMbps, observeCpu) {
    const startedAt = new Date().toISOString()
    const report = { local, targetMbps, observeCpu, startedAt, samples: [], status: 'Подготовка Chrome', completed: false }
    const prefix = local ? 'local-capacity-' : 'vps-capacity-'
    const path = resolve(directory, prefix + startedAt.replace(/[:.]/g, '-'))
    mkdirSync(directory, { recursive: true })
    save(path, report)
    console.log('Отчёт', path + '.md')
    console.log(local ? 'Локальный WebRTC без VPS.'
        : `Закрытый TURN. Маршрут VPN не проверяется. До 90 с, около ${targetMbps * 10} МБ.`)

    const controller = new AbortController()
    const { signal } = controller
    const cancel = reason => controller.abort(reason)
    const interrupt = () => cancel('Остановлено пользователем.')
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    for (const name of signals) process.on(name, interrupt)
    const deadline = setTimeout(() => cancel('Истекли 90 с.'), 90_000)
    let browser
    let backend
    let page
    signal.addEventListener('abort', () => { void page?.close().catch(() => {}) }, { once: true })

    function checkpoint() {
        try {
            save(path, report)
        } catch {
            cancel('Не удалось сохранить промежуточные результаты.')
        }
    }

    try {
        const code = await bundleProbe('turnCapacity.js')
        signal.throwIfAborted()
        browser = await launchChrome(true)
        signal.throwIfAborted()
        report.version = browser.version()
        page = await openProbe(browser, code, progress => {
            if (signal.aborted) return false
            report.chrome = progress
            report.status = 'Chrome · ' + progress.phase
            checkpoint()
            return !signal.aborted
        })
        signal.throwIfAborted()
        if (!local) {
            report.status = 'Проверка закрытого TURN и фона VPS'
            const { startPrivateTurn } = await import('./vpsPrivate.mjs')
            backend = await startPrivateTurn({
                capacity: true, observeCpu, signal, onStop: cancel,
                onIssue(admission) {
                    report.admission = admission
                },
                onSample(sample) {
                    report.samples.push(sample)
                    checkpoint()
                }
            })
        }
        signal.throwIfAborted()
        const iceServers = backend ? await backend.issue(24) : []
        signal.throwIfAborted()
        if (backend && new Set(iceServers.map(server => server.username)).size !== 24) {
            cancel('Нужны 24 отдельных комплекта реквизитов TURN.')
            signal.throwIfAborted()
        }
        const { result, failure } = await page.evaluate(async ({ iceServers, targetMbps }) => {
            const { runCapacity, TurnRoomError } = await import('/probe.js')
            try {
                return { result: await runCapacity({ iceServers, targetMbps, onProgress: window.reportProgress }) }
            } catch (error) {
                return { failure: error instanceof TurnRoomError ? error.message : 'Сбой сценария WebRTC' }
            }
        }, { iceServers, targetMbps })
        signal.throwIfAborted()
        if (failure || result.relay !== !local || result.pairs !== 24 || result.seconds !== 30
            || result.targetMbps !== targetMbps) {
            cancel(failure || 'Не подтверждены параметры маршрута.')
            signal.throwIfAborted()
        }
        report.chrome = result
        // После pc.close() Chrome нужно время на отправку TURN Refresh с нулевым сроком.
        if (backend) await delay(1000, undefined, { signal })
        report.completed = true
    } catch {
        report.status = signal.aborted ? signal.reason : 'Сбой на этапе «' + report.status + '».'
    } finally {
        const [chrome, ssh] = await Promise.allSettled([browser?.close(), backend?.stop()])
        clearTimeout(deadline)
        for (const name of signals) process.off(name, interrupt)
        report.finishedAt = new Date().toISOString()
        report.cleanup = chrome.status === 'fulfilled' && ssh.status === 'fulfilled' && (!backend || ssh.value === 0)
        if (signal.aborted) {
            report.completed = false
            report.status = signal.reason
        }
        if (report.completed) {
            const { delivered, sustained } = summarize(report)
            report.status = local
                ? (delivered ? 'Локальная доставка подтверждена.' : 'Критерий локальной доставки не выполнен.')
                : (sustained ? `Устойчивые ${targetMbps} Мбит/с в обе стороны подтверждены.`
                    : `Устойчивые ${targetMbps} Мбит/с не подтверждены.`)
        }
        save(path, report)
        console.log(report.status)
        if (!report.completed || !report.cleanup || !(local ? report.summary.delivered : report.summary.sustained)) {
            process.exitCode = 1
        }
    }
}

const [mode, option, ...extra] = process.argv.slice(2)
const local = ['--local', '--local30', '--local35'].includes(mode)
const remote = ['--chrome30', '--chrome35', '--chrome40'].includes(mode)
const observeCpu = remote && option === '--observe-cpu'
if (extra.length || !(local || remote) || (option !== undefined && !observeCpu)) {
    console.error('node tools/turn-probe/vpsCapacity.mjs --local | --local30 | --local35 | (--chrome30 | --chrome35 | --chrome40) [--observe-cpu]')
    process.exitCode = 1
} else {
    const targetMbps = mode === '--local' ? 40 : Number(mode.slice(-2))
    run(local, targetMbps, observeCpu).catch(() => {
        console.error('Не удалось записать отчёт или завершить стенд.')
        process.exitCode = 1
    })
}
