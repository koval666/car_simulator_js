import { bundleProbe, launchChrome, openProbe } from './vpsBrowser.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import {
    createRoomReport, hasRoomTraffic, loadObservationNote, roomPairCount, roomVpsIntervals, sessionLimitBps,
    summarizeRooms, summarizeVps
} from './vpsRoomReport.mjs'
import { assessRoute, readRouteCounters } from './vpsRoute.mjs'

const stages = [[2, 'normal'], [4, 'normal'], [8, 'normal'], [16, 'normal'], [16, 'dense'], [16, 'handover']]

const twoRoomStages = [[2, 'normal'], [16, 'normal'], [16, 'dense']]

class MeasurementError extends Error {}

const invalidPeaks = 'Нет корректных данных о пиках отправки и приёма WebRTC.'
const sessionLimitReached = 'Пик сеанса достиг 250 000 Б/с.'

function hasValidPeaks(sample) {
    return Number.isFinite(sample?.peakSendBps) && sample.peakSendBps >= 0
        && Number.isFinite(sample.peakReceiveBps) && sample.peakReceiveBps >= 0
}

function monitorSession(stage, index, progress, local, cancel) {
    if (!hasValidPeaks(progress)) return cancel(invalidPeaks)

    const { peakSendBps, peakReceiveBps } = progress
    if (stage.roomProgress) stage.roomProgress[index] = progress
    else stage.progress = { peakSendBps, peakReceiveBps, handover: progress.handover ?? stage.progress?.handover }
    if (!local && Math.max(peakSendBps, peakReceiveBps) >= sessionLimitBps) {
        cancel(sessionLimitReached)
    }
}

function createRoomStart(roomCount) {
    const ready = new Set()
    const start = Promise.withResolvers()
    return {
        wait(index) {
            ready.add(index)
            if (ready.size === roomCount) start.resolve(true)
            return start.promise
        },
        cancel() {
            start.resolve(false)
        }
    }
}

async function issueRoomServers(backend, size, signal) {
    const pairs = roomPairCount(size)
    signal.throwIfAborted()
    const iceServers = backend ? await backend.issue(pairs) : []
    signal.throwIfAborted()
    if (backend && iceServers.length !== pairs) throw new MeasurementError('Не хватает ключей TURN.')

    return iceServers
}

async function measureRoom(page, stage, iceServers, signal) {
    const { size, scenario, seconds, reserveRates, reserveHz, tls } = stage
    const pairs = roomPairCount(size)
    const { room, failure } = await page.evaluate(async options => {
        const { runTurnRoom, TurnRoomError } = await import('/probe.js')
        try {
            // Передаём снимок 84 сеансов одной строкой, чтобы Playwright не кодировал каждое поле отдельно.
            const onProgress = options.concurrent
                ? progress => window.reportProgress(JSON.stringify(progress))
                : window.reportProgress
            const room = await runTurnRoom({
                ...options, onProgress, onReady: options.concurrent ? window.waitForRooms : undefined
            })
            return { room }
        } catch (error) {
            return { failure: error instanceof TurnRoomError ? error.message : 'Сбой сценария WebRTC' }
        }
    }, {
        size, scenario, seconds, reserveRates, reserveHz, iceServers, tls, concurrent: Boolean(stage.rooms),
        deliveryDetails: size === 16 && (stage.roomCount === 3 || stage.roomCount === 4)
    })
    signal.throwIfAborted()
    if (failure) throw new MeasurementError(failure + '.')
    if (room.relay !== Boolean(iceServers.length) || room.links !== pairs || !Array.isArray(room.sessions)
        || room.sessions.length !== pairs * 2) {
        throw new MeasurementError('Не подтверждены все маршруты WebRTC.')
    }
    for (const session of room.sessions) {
        if (tls && (session.localType !== 'relay' || session.relayProtocol !== 'tls')) {
            throw new MeasurementError('Не подтверждён TURN через TLS на обеих сторонах пары.')
        }
        if (!hasValidPeaks(session)) throw new MeasurementError(invalidPeaks)
        if (room.relay && Math.max(session.peakSendBps, session.peakReceiveBps) >= sessionLimitBps) {
            throw new MeasurementError(sessionLimitReached)
        }
    }
    if (!room.sessions.some(session => session.received > 0)) {
        throw new MeasurementError('В комнате не доставлен ни один игровой пакет.')
    }
    if (scenario === 'handover' && (room.host !== 1 || !Number.isFinite(room.switchedMs))) {
        throw new MeasurementError('Не подтверждена смена хоста.')
    }
    if (reserveRates === 'host-only' && !stage.rooms && !hasRoomTraffic(room, stage, !room.relay)) {
        throw new MeasurementError('Не подтверждены игровые маршруты через хоста или готовность резервных связей.')
    }
    return room
}

async function measureRooms(pages, stage, backend, signal) {
    // Сборщик обрабатывает только один запрос за раз. Выдаём все партии до открытия связей.
    const servers = []
    for (let index = 0; index < pages.length; index++) {
        servers.push(await issueRoomServers(backend, stage.size, signal))
    }
    await Promise.all(pages.map(async (page, index) => {
        stage.rooms[index] = await measureRoom(page, stage, servers[index], signal)
    }))
    const error = summarizeRooms(stage, !backend)
    if (error) throw new MeasurementError(error)
}

async function confirmTlsPair(stage, intervals, signal) {
    const { room, samples, admission } = stage
    const { selected, total } = room.tlsRelayPorts
    const end = room.startedAtMs + room.elapsedMs
    const released = () => samples.some(sample => sample.earliestStartMs >= end
        && sample.allocations === 0 && sample.tlsConnections === 0)
    for (let attempt = 0; attempt < 20 && !released(); attempt++) {
        await wait(250, undefined, { signal })
    }
    stage.tlsReleased = released()

    if (admission?.length !== 1 || admission[0].count !== 1 || !hasRoomTraffic(room, stage, false)
        || selected !== 2 || total < selected) {
        throw new MeasurementError('Не подтверждены одна выдача и две выбранные стороны TLS.')
    }
    if (samples.some(sample => sample.allocations > total || sample.tlsConnections > total || sample.tlsStarted > total)) {
        throw new MeasurementError('Порты coturn или соединения HAProxy не объясняются кандидатами Chrome.')
    }
    if (!intervals.some(sample => sample.allocations === total && sample.tlsConnections === total
        && sample.tlsStarted === total && sample.rxMbps > 0 && sample.txMbps > 0
        && sample.tlsRxMbps > 0 && sample.tlsTxMbps > 0)) {
        throw new MeasurementError('Не совпали порты Chrome, coturn и двусторонний трафик TLS в одном интервале.')
    }
    if (!stage.tlsReleased) throw new MeasurementError('После завершения пары остались порты coturn или соединения TLS.')
}

async function run(mode, roomCount, reserveHz, tls, long, shortScenario) {
    const multiRoom = roomCount > 1
    const local = mode === '--local'
    const chrome = mode === '--chrome'
    const loadTest = chrome || mode === '--run'
    const pairOnly = mode === '--pair' || tls
    const verify = mode === '--pair' || mode === '--verified'
    const schedule = long ? [[2, 'normal'], [16, 'dense', 600]]
        : shortScenario ? [[2, 'normal'], [16, shortScenario]]
        : multiRoom ? twoRoomStages : pairOnly ? stages.slice(0, 1) : stages
    const { report, save } = createRoomReport(local, pairOnly, chrome, roomCount, reserveHz, tls)
    if (shortScenario) report.shortScenario = shortScenario
    if (verify) report.route = null
    const controller = new AbortController()
    const { signal } = controller
    const cancel = reason => controller.abort(reason)
    const interrupt = () => cancel('Остановлено пользователем.')
    const minutes = long ? 13 : 5
    const timeout = setTimeout(() => cancel(`Истекло ${minutes} минут.`), minutes * 60_000)
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    for (const name of signals) process.on(name, interrupt)

    let browser
    let backend
    let current
    let roomStart
    let pendingCheckpoint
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
            console.log(loadObservationNote)
            console.log(tls ? 'Установленный Chrome. Одна пара через TURN TLS 443, 20 с передачи.'
                : long ? 'Установленный Chrome. Пара 20 с, затем 2 × 16 игроков в плотной группе 600 с. ' +
                    'Около 11 мин и 3 ГБ суммарно. После игры до 650 с на освобождение портов TURN.'
                : shortScenario ? `Установленный Chrome. Пара 20 с, затем ${roomCount} × 16 игроков (${shortScenario}) 20 с. ` +
                    `Около ${roomCount * (shortScenario === 'dense' ? 55 : 20)} МБ суммарно. После игры до 650 с на освобождение портов TURN.`
                : multiRoom ? 'Установленный Chrome. Первая пара, затем два заезда по 2 × 16 игроков. Около 2 мин и 180–220 МБ за серию.'
                : 'Установленный Chrome. После проверки обмена первой пары ещё 5 этапов. Около 3 мин и 200–300 МБ за серию.')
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
        browser = await launchChrome(chrome || multiRoom)
        signal.throwIfAborted()
        report.chrome = browser.version()
        report.status = 'Подготовка локальной страницы WebRTC'
        const pages = []
        for (let index = 0; index < roomCount; index++) {
            const page = await openProbe(browser, code, data => {
                if (!current || signal.aborted) return false
                const progress = current.rooms ? JSON.parse(data) : data
                monitorSession(current, index, progress, local, cancel)
                if (local && !signal.aborted) {
                    // Объединяем близкие отсчёты комнат, не задерживая ответ игровому циклу записью на диск.
                    pendingCheckpoint ??= setTimeout(() => {
                        pendingCheckpoint = undefined
                        checkpoint()
                    }, 50)
                }
                return !signal.aborted
            }, multiRoom ? () => roomStart?.wait(index) ?? false : undefined)
            pages.push(page)
            signal.throwIfAborted()
        }

        if (!local) {
            report.status = 'Проверка закрытой выдачи и мониторинга VPS'
            console.log(report.status)
            const { startPrivateTurn } = await import('./vpsPrivate.mjs')
            signal.throwIfAborted()
            backend = await startPrivateTurn({
                signal, loadTest, observeLoad: chrome, tls,
                onStop: cancel,
                onIssue(admission) {
                    if (loadTest) {
                        current.admission ??= []
                        current.admission.push(admission)
                    }
                },
                onSample(sample) {
                    const samples = current ? current.samples : report.baseline
                    samples.push(sample)
                    checkpoint()
                }
            })
        }

        for (const [index, [size, scenario, seconds = 20]] of schedule.entries()) {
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
            current = {
                size, scenario, seconds, reserveRates: report.reserveRates, reserveHz, tls,
                startedMs: Date.now(), samples: []
            }
            const concurrent = multiRoom && index > 0
            if (concurrent) {
                current.roomCount = roomCount
                current.rooms = []
                current.roomProgress = []
                roomStart = createRoomStart(roomCount)
            }
            report.stages.push(current)
            const players = concurrent ? roomCount + ' × ' + size : size
            report.status = '[' + report.stages.length + '/' + schedule.length + '] ' + players + ' · ' + scenario
            console.log(report.status)
            save()

            const deadline = setTimeout(() => cancel('Истекло время этапа.'), (seconds + 40) * 1000)
            const abort = () => {
                roomStart?.cancel()
                for (const page of pages) void page.close().catch(() => {})
            }
            signal.addEventListener('abort', abort)
            try {
                if (concurrent) {
                    await measureRooms(pages, current, backend, signal)
                    signal.throwIfAborted()
                    continue
                }

                const servers = await issueRoomServers(backend, size, signal)
                const room = await measureRoom(pages[0], current, servers, signal)
                current.room = room
                monitorSession(current, 0, {
                    peakSendBps: Math.max(...room.sessions.map(session => session.peakSendBps)),
                    peakReceiveBps: Math.max(...room.sessions.map(session => session.peakReceiveBps))
                }, local, cancel)
                signal.throwIfAborted()

                const intervals = roomVpsIntervals(current.samples, room)
                if (!local) current.vps = summarizeVps(intervals, chrome)
                if (scenario === 'handover' && (!room.handover?.firstStateMs.every(Number.isFinite)
                    || !room.handover.firstForwardMs.every(Number.isFinite))) {
                    throw new MeasurementError('Не все обычные игроки приняли новые снимки после смены хоста.')
                }
                if (scenario === 'handover' && reserveHz === 0
                    && (!room.handover.firstBackupStateMs?.every(Number.isFinite)
                        || !room.handover.firstBackupForwardMs?.every(Number.isFinite))) {
                    throw new MeasurementError('Не все резервы приняли новые снимки после смены хоста.')
                }
                if ((chrome || multiRoom) && index === 0
                    && !room.sessions.every(session => session.sent > 0 && session.received > 0)) {
                    throw new MeasurementError('Не подтверждён двусторонний обмен первой пары.')
                }
                if (chrome && index === 0) {
                    if (tls) await confirmTlsPair(current, intervals, signal)
                    else if (!intervals.some(sample => sample.allocations === 2 && sample.rxMbps > 0 && sample.txMbps > 0)) {
                        throw new MeasurementError('Не подтверждён двусторонний трафик VPS при двух выделениях TURN.')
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
                roomStart?.cancel()
                roomStart = undefined
                signal.removeEventListener('abort', abort)
                clearTimeout(deadline)
                clearTimeout(pendingCheckpoint)
                pendingCheckpoint = undefined
                current.endedMs = Date.now()
                save()
            }
        }
        report.status = tls ? 'Подтверждён двусторонний обмен одной пары через TURN TLS 443.'
            : pairOnly ? 'Проверена одна пара. Счётчики подтверждают обход AmneziaVPN.' : 'Выполнены все этапы.'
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
        if ((long || shortScenario) && backend && !signal.aborted) {
            const status = report.status
            report.status += ' Проверяется освобождение портов TURN после закрытия Chrome и сборщика.'
            console.log(report.status)
            checkpoint()
            try {
                const { waitForTurnRelease } = await import('./vpsPrivate.mjs')
                report.release = await waitForTurnRelease(signal)
                if (report.release.at(-1)?.allocations !== 0) throw new MeasurementError()
                report.status = status + ' Все выделения TURN освобождены.'
            } catch {
                report.status = status + ' Освобождение портов TURN не подтверждено.'
                process.exitCode = 1
            }
        }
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
const tls = mode === '--chrome' && extra.length === 1 && extra[0] === '--tls'
const shortRooms = extra.find(value => /^--rooms=[34]$/.test(value))
const shortScenario = extra.find(value => value === '--normal' || value === '--dense')?.slice(2)
const twoRooms = extra.includes('--two-rooms')
const long = extra.includes('--long')
const options = extra.filter(value => value !== '--two-rooms' && value !== '--long')
const adaptive = options[0]?.match(/^--adaptive-reserves(?:=(15|10|5|2))?$/)
const hostOnly = extra.includes('--host-only')
const validSeries = shortRooms ? extra.length === 3 && hostOnly && Boolean(shortScenario)
    : long ? twoRooms && hostOnly && extra.length === 3
    : extra.length === Number(twoRooms) + Number(hostOnly || Boolean(adaptive))
const validOptions = ['--local', '--chrome'].includes(mode)
    ? tls || validSeries
    : ['--run', '--pair', '--verified'].includes(mode) && !extra.length
if (!validOptions) {
    console.error('node tools/turn-probe/vpsRoom.mjs (--local | --chrome) ([--two-rooms] [--host-only | --adaptive-reserves[=15|10|5|2]] | --two-rooms --host-only --long) | --chrome --tls | --run | --pair | --verified')
    console.error('node tools/turn-probe/vpsRoom.mjs (--local | --chrome) (--rooms=3 | --rooms=4) --host-only (--normal | --dense)')
    console.error('С --chrome для --long, --rooms=3 и --rooms=4 после игры до 650 с на проверку освобождения портов TURN.')
    process.exitCode = 1
} else {
    const roomCount = shortRooms ? Number(shortRooms.slice('--rooms='.length)) : twoRooms ? 2 : 1
    const reserveHz = hostOnly ? 0 : adaptive ? Number(adaptive[1] ?? 15) : 60
    run(mode, roomCount, reserveHz, tls, long, shortScenario).catch(() => {
        console.error('Не удалось записать отчёт или завершить стенд.')
        process.exitCode = 1
    })
}
