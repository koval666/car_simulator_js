import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { bundleProbe, launchChrome, openProbe } from './vpsBrowser.mjs'
import { replaceFile } from './vpsRoomReport.mjs'

const root = resolve(import.meta.dirname, '../..')
const directory = resolve(root, 'reports/multiplayer')

function summarize(report) {
    const { samples, chrome, local } = report
    const end = chrome?.finishedAtMs ?? chrome?.startedAtMs + (chrome?.windows?.length ?? 0) * 1000
    const full = samples.filter(s => s.durationMs >= 1000 && s.durationMs < 1100
        && s.earliestStartMs >= chrome?.startedAtMs && s.latestEndMs <= end)
    const both = full.filter(s => s.rxMbps >= 40 && s.txMbps >= 40)
    const duration = full.reduce((sum, s) => sum + s.durationMs, 0)
    const average = field => full.reduce((sum, s) => sum + s[field] * s.durationMs, 0) / duration
    const peak = field => samples.length ? Math.max(...samples.map(s => s[field])) : null
    const lossPercent = chrome?.sentPackets && chrome.lostPackets != null
        ? 100 * chrome.lostPackets / chrome.sentPackets : null
    const delivered = chrome?.verifiedEndpoints === 48 && chrome.activeEndpoints === 48
        && chrome.windows?.length === 30 && chrome.sentMbps >= 39.6 && chrome.receivedMbps >= 39.6
        && lossPercent != null && lossPercent < 1
    return {
        lossPercent, delivered,
        fullSeconds: full.length, bothAt40: both.length,
        bothPercent: full.length ? 100 * both.length / full.length : null,
        rxMbps: full.length ? average('rxMbps') : null,
        txMbps: full.length ? average('txMbps') : null,
        minRxMbps: full.length ? Math.min(...full.map(s => s.rxMbps)) : null,
        minTxMbps: full.length ? Math.min(...full.map(s => s.txMbps)) : null,
        peakCpuPercent: peak('cpuPercent'), peakRamPercent: peak('ramPercent'),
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
    const { local, status, chrome, summary: s } = report
    const lines = [
        '# Chrome · 40 Мбит/с на входе и выходе',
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
        lines.push('', '## Интерфейс VPS', '',
            'Учитываются все службы интерфейса. Полные секундные интервалы (1,00–1,10 с) целиком внутри окна Chrome с учётом неопределённости часов при выдаче TURN.',
            '',
            `RX и TX одновременно ≥40 Мбит/с в ${s.bothAt40} из ${s.fullSeconds} интервалов (${format(s.bothPercent)}%).`,
            `RX / TX в среднем ${format(s.rxMbps)} / ${format(s.txMbps)} Мбит/с, минимум ${format(s.minRxMbps)} / ${format(s.minTxMbps)} Мбит/с.`,
            `Пики за весь запуск RX / TX ${format(s.peakRxMbps)} / ${format(s.peakTxMbps)} Мбит/с, CPU ${format(s.peakCpuPercent)}%, RAM ${format(s.peakRamPercent)}%.`,
            `Ошибок и отбросов интерфейса ${s.interfaceLosses}. Отсчётов с блокировкой по полосе в observe ${s.blockedSamples}.`,
            '',
            'Критерий устойчивости требует минимум 28 полных интервалов, во всех RX и TX от 40 Мбит/с и 48 выделений. В Chrome все 48 сторон активны, средняя отправка и доставка от 39,6 Мбит/с, потери ниже 1%.')
    }
    return lines.join('\n') + '\n'
}

function save(path, report) {
    report.summary = summarize(report)
    replaceFile(path + '.json', JSON.stringify(report, null, 2) + '\n')
    replaceFile(path + '.md', markdown(report))
}

async function run(local) {
    const startedAt = new Date().toISOString()
    const report = { local, startedAt, samples: [], status: 'Подготовка Chrome', completed: false }
    const prefix = local ? 'local-capacity-' : 'vps-capacity-'
    const path = resolve(directory, prefix + startedAt.replace(/[:.]/g, '-'))
    mkdirSync(directory, { recursive: true })
    save(path, report)
    console.log('Отчёт', path + '.md')
    console.log(local ? 'Локальный WebRTC без VPS.' : 'Закрытый TURN. Маршрут VPN не проверяется. До 90 с, около 400 МБ.')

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
                capacity: true, signal, onStop: cancel,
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
        const { result, failure } = await page.evaluate(async iceServers => {
            const { runCapacity, TurnRoomError } = await import('/probe.js')
            try {
                return { result: await runCapacity({ iceServers, onProgress: window.reportProgress }) }
            } catch (error) {
                return { failure: error instanceof TurnRoomError ? error.message : 'Сбой сценария WebRTC' }
            }
        }, iceServers)
        signal.throwIfAborted()
        if (failure || result.relay !== !local || result.pairs !== 24 || result.seconds !== 30) {
            cancel(failure || 'Не подтверждены параметры маршрута.')
            signal.throwIfAborted()
        }
        report.chrome = result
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
                : (sustained ? 'Устойчивые 40 Мбит/с в обе стороны подтверждены.' : 'Устойчивые 40 Мбит/с не подтверждены.')
        }
        save(path, report)
        console.log(report.status)
        if (!report.completed || !report.cleanup || !(local ? report.summary.delivered : report.summary.sustained)) {
            process.exitCode = 1
        }
    }
}

const [mode, ...extra] = process.argv.slice(2)
if (extra.length || !['--local', '--chrome40'].includes(mode)) {
    console.error('node tools/turn-probe/vpsCapacity.mjs --local | --chrome40')
    process.exitCode = 1
} else {
    run(mode === '--local').catch(() => {
        console.error('Не удалось записать отчёт или завершить стенд.')
        process.exitCode = 1
    })
}
