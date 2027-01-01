import { bundleProbe, launchChrome, openProbe } from './vpsBrowser.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { createRoomReport, roomVpsIntervals, sessionLimitBps, summarizeVps } from './vpsRoomReport.mjs'
import { assessRoute, readRouteCounters } from './vpsRoute.mjs'

const stages = [[2, 'normal'], [4, 'normal'], [8, 'normal'], [16, 'normal'], [16, 'dense'], [16, 'handover']]

class MeasurementError extends Error {}

const invalidPeaks = 'Нет корректных данных о пиках отправки и приёма WebRTC.'

function hasValidPeaks(sample) {
    return Number.isFinite(sample?.peakSendBps) && sample.peakSendBps >= 0
        && Number.isFinite(sample.peakReceiveBps) && sample.peakReceiveBps >= 0
}

function monitorSession(stage, progress, local, cancel) {
    if (!hasValidPeaks(progress)) return cancel(invalidPeaks)

    const { peakSendBps, peakReceiveBps } = progress
    stage.progress = { peakSendBps, peakReceiveBps }
    if (!local && Math.max(peakSendBps, peakReceiveBps) >= sessionLimitBps) {
        cancel('Пик сеанса достиг 250 000 Б/с.')
    }
}

async function measureRoom(page, stage, backend, signal) {
    const { size, scenario, seconds } = stage
    const pairs = size === 2 ? 1 : size * 3 - 6
    signal.throwIfAborted()
    const iceServers = backend ? await backend.issue(pairs) : []
    signal.throwIfAborted()
    if (backend && iceServers.length !== pairs) throw new MeasurementError('Не хватает ключей TURN.')

    const { room, failure } = await page.evaluate(async options => {
        const { runTurnRoom, TurnRoomError } = await import('/probe.js')
        try {
            const room = await runTurnRoom({ ...options, onProgress: window.reportProgress })
            return { room }
        } catch (error) {
            return { failure: error instanceof TurnRoomError ? error.message : 'Сбой сценария WebRTC' }
        }
    }, { size, scenario, seconds, iceServers })
    signal.throwIfAborted()
    if (failure) throw new MeasurementError(failure + '.')
    if (room.relay !== Boolean(backend) || room.links !== pairs || !Array.isArray(room.sessions)
        || room.sessions.length !== pairs * 2) {
        throw new MeasurementError('Не подтверждены все маршруты WebRTC.')
    }
    for (const session of room.sessions) {
        if (!hasValidPeaks(session)) throw new MeasurementError(invalidPeaks)
    }
    if (!room.sessions.some(session => session.received > 0)) {
        throw new MeasurementError('В комнате не доставлен ни один игровой пакет.')
    }
    if (scenario === 'handover' && (room.host !== 1 || !Number.isFinite(room.switchedMs))) {
        throw new MeasurementError('Не подтверждена смена хоста.')
    }
    return room
}

async function run(mode) {
    const local = mode === '--local'
    const chrome = mode === '--chrome'
    const pairOnly = mode === '--pair'
    const verify = pairOnly || mode === '--verified'
    const schedule = pairOnly ? stages.slice(0, 1) : stages
    const { report, save } = createRoomReport(local, pairOnly, chrome)
    if (verify) report.route = null
    const controller = new AbortController()
    const { signal } = controller
    const cancel = reason => controller.abort(reason)
    const interrupt = () => cancel('Остановлено пользователем.')
    const timeout = setTimeout(() => cancel('Истекло 5 минут.'), 300_000)
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    for (const name of signals) process.on(name, interrupt)

    let browser
    let backend
    let current
    function checkpoint() {
        try {
            save()
        } catch {
            cancel('Не удалось обновить отчёт.')
        }
    }

    try {
        if (local) {
            console.log('Локальный WebRTC без VPS, SSH и TURN. VPN можно оставить включённым.')
        } else if (chrome) {
            console.log(report.routeNote)
            console.log('Установленный Chrome. После проверки обмена первой пары ещё 5 этапов. Около 3 мин и 200–300 МБ за серию.')
        } else if (verify) {
            console.log('Проверка маршрута Chrome при активном AmneziaVPN. Одна пара через TURN, 20 с передачи.')
            if (!pairOnly) console.log('Только при подтверждении обхода VPN последуют ещё 5 этапов, ориентировочно 200–300 МБ за серию.')
        } else {
            console.log('Запускать лично после отключения VPN. Если VPN включён, нажмите Ctrl+C сейчас.')
            console.log('Старт через 5 с. Около 3 мин и 200–300 МБ суммарно в обе стороны.')
            await wait(5000, undefined, { signal })
        }

        report.status = 'Подготовка модуля комнаты через Vite'
        const code = await bundleProbe('turnRoom.js')
        signal.throwIfAborted()
        report.status = 'Запуск Chrome'
        browser = await launchChrome(chrome)
        signal.throwIfAborted()
        report.chrome = browser.version()
        report.status = 'Подготовка локальной страницы WebRTC'
        const page = await openProbe(browser, code, progress => {
            if (!current || signal.aborted) return false
            monitorSession(current, progress, local, cancel)
            if (local) checkpoint()
            return !signal.aborted
        })
        signal.throwIfAborted()

        if (!local) {
            report.status = 'Проверка закрытой выдачи и мониторинга VPS'
            console.log(report.status)
            const { startPrivateTurn } = await import('./vpsPrivate.mjs')
            signal.throwIfAborted()
            backend = await startPrivateTurn({
                signal,
                onStop: cancel,
                onSample(sample) {
                    const samples = current ? current.samples : report.baseline
                    samples.push(sample)
                    checkpoint()
                }
            })
        }

        for (const [index, [size, scenario]] of schedule.entries()) {
            signal.throwIfAborted()
            if (verify && index > 0 && report.route?.direct !== true) {
                throw new MeasurementError('Для продолжения нужна успешная проверка маршрута в этом запуске.')
            }
            const checkRoute = verify && index === 0
            let before
            if (checkRoute) {
                report.status = 'Проверка интерфейсов перед первой парой.'
                before = await readRouteCounters(signal)
                if (!before) throw new MeasurementError('Нужны активный AmneziaVPN, один физический адаптер и доступ к их счётчикам.')
            }
            current = { size, scenario, seconds: 20, startedMs: Date.now(), samples: [] }
            report.stages.push(current)
            report.status = '[' + report.stages.length + '/' + schedule.length + '] ' + size + ' · ' + scenario
            console.log(report.status)
            save()

            const deadline = setTimeout(() => cancel('Истекла минута на этап.'), 60_000)
            const abort = () => { void page.close().catch(() => {}) }
            signal.addEventListener('abort', abort)
            try {
                const room = await measureRoom(page, current, backend, signal)
                current.room = room
                monitorSession(current, {
                    peakSendBps: Math.max(...room.sessions.map(session => session.peakSendBps)),
                    peakReceiveBps: Math.max(...room.sessions.map(session => session.peakReceiveBps))
                }, local, cancel)
                signal.throwIfAborted()

                const intervals = roomVpsIntervals(current.samples, room)
                if (!local) current.vps = summarizeVps(intervals)
                if (chrome && index === 0) {
                    const delivered = room.sessions.every(session => session.sent > 0 && session.received > 0)
                    const measured = intervals.some(sample =>
                        sample.allocations === 2 && sample.rxMbps > 0 && sample.txMbps > 0)
                    if (!delivered || !measured) {
                        throw new MeasurementError('Не подтверждены двусторонний обмен первой пары и трафик VPS при двух выделениях TURN.')
                    }
                    console.log('Первая пара передала игровые пакеты в обе стороны. На VPS есть входящий и исходящий трафик.')
                }

                if (checkRoute) {
                    await wait(1000, undefined, { signal })
                    const after = await readRouteCounters(signal)
                    signal.throwIfAborted()
                    report.route = assessRoute(before, after, room)
                    if (!report.route?.direct) throw new MeasurementError('Обход AmneziaVPN не подтверждён. Остановка после первой пары.')
                    console.log('Счётчики первой пары подтверждают передачу Chrome вне AmneziaVPN.')
                }
            } finally {
                signal.removeEventListener('abort', abort)
                clearTimeout(deadline)
                current.endedMs = Date.now()
                save()
            }
        }
        report.status = pairOnly ? 'Проверена одна пара. Счётчики подтверждают обход AmneziaVPN.' : 'Выполнены все этапы.'
    } catch (error) {
        const fallback = current ? 'Прервано выполнение этапа в браузере.' : 'Не удалось подготовить стенд.'
        const reason = error instanceof MeasurementError ? error.message : fallback
        report.status = (signal.aborted ? signal.reason : reason) + ' ' + report.status
        process.exitCode = 1
    } finally {
        const [chromeClose, ssh] = await Promise.allSettled([browser?.close(), backend?.stop()])
        const failed = chromeClose.status === 'rejected' || ssh.status === 'rejected' || (backend && ssh.value !== 0)
        if (failed) {
            report.status += ' Не подтверждено завершение временных процессов.'
            process.exitCode = 1
        }
        clearTimeout(timeout)
        for (const name of signals) process.off(name, interrupt)
        report.finishedAt = new Date().toISOString()
        console.log(report.status)
        try {
            save()
        } finally {
            if (mode === '--run' && !failed) console.log('Можно включить VPN и сообщить в чат о завершении.')
        }
    }
}

const [mode, ...extra] = process.argv.slice(2)
if (extra.length || !['--local', '--run', '--chrome', '--pair', '--verified'].includes(mode)) {
    console.error('node tools/turn-probe/vpsRoom.mjs --local | --run | --chrome | --pair | --verified')
    process.exitCode = 1
} else {
    run(mode).catch(() => {
        console.error('Не удалось записать отчёт или завершить стенд.')
        process.exitCode = 1
    })
}
