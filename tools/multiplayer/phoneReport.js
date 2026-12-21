const networks = { wifi: 'Wi-Fi', mobile: 'мобильная сеть', wired: 'кабель', unknown: 'сеть не указана' }
const stages = {
    relayMs: 'Соединение с реле',
    publishMs: 'Подтверждение публикации',
    searchMs: 'Поиск комнаты',
    descriptionMs: 'Подготовка параметров WebRTC',
    confirmationMs: 'Подтверждение отправки реле',
    signalingMs: 'Сигнализация',
    directMs: 'Открытие прямого канала'
}
const failures = {
    relay: 'Не удалось открыть соединение WebSocket с реле',
    disconnected: 'Соединение с реле прервалось до завершения обмена параметрами',
    subscription: 'Подписка на параметры соединения недоступна',
    publish: 'Реле не подтвердило запись объявления',
    search: 'Не удалось найти объявление этой проверки',
    host: 'Хост не ответил на предложение гостя',
    guest: 'За отведённое время гость не прислал предложение',
    prepare: 'Не удалось подготовить параметры WebRTC для отправки',
    linkFailed: 'Соединение WebRTC закрылось во время обмена параметрами',
    noCandidates: 'Браузер завершил сбор ICE без кандидатов',
    sending: 'Не удалось отправить параметры WebRTC через реле',
    sendTimeout: 'Истекло время ожидания подтверждения отправки параметров WebRTC от реле',
    rejected: 'Реле отклонило параметры WebRTC',
    signaling: 'Не удалось обменяться параметрами соединения',
    direct: 'Не удалось установить прямое соединение WebRTC',
    interrupted: 'Связь прервалась во время проверки',
    canceled: 'Проверка остановлена'
}
const steps = {
    createEndpoint: 'Создание соединения и каналов',
    setRemoteDescription: 'Применение предложения гостя',
    setLocalDescription: 'Создание локальных параметров',
    sending: 'Отправка параметров',
    host: 'Ожидание ответа хоста',
    signaling: 'Применение ответа хоста',
    direct: 'Открытие прямого канала'
}
const errorCodes = [
    'timeout', 'linkClosed', 'channelClosed', 'channelError', 'iceFailed', 'connectionFailed',
    'AbortError', 'InvalidAccessError', 'InvalidStateError', 'NotAllowedError', 'NotSupportedError',
    'OperationError', 'RTCError', 'SecurityError', 'SyntaxError', 'TypeError'
]
const browsers = {
    'Samsung Internet': /SamsungBrowser\/(\d{1,3})/,
    Edge: /Edg(?:e|A|iOS)?\/(\d{1,3})/,
    Opera: /OPR\/(\d{1,3})/,
    Firefox: /(?:Firefox|FxiOS)\/(\d{1,3})/,
    Chrome: /(?:Chrome|CriOS)\/(\d{1,3})/,
    Safari: /Version\/(\d{1,3}).*Safari/
}
const platforms = {
    Android: /Android/, iOS: /iPhone|iPad/, Windows: /Windows/,
    macOS: /Macintosh/, ChromeOS: /CrOS/, Linux: /Linux/
}
const counters = [
    'hz', 'sent', 'received', 'missing', 'late', 'skipped', 'throttled',
    'peakBufferedBytes', 'sentBytes', 'receivedBytes', 'rttSamples'
]
const delays = ['elapsedMs', 'maxGapMs', 'minRttMs', 'meanRttMs', 'maxRttMs']
const volumes = ['transportSentBytes', 'transportReceivedBytes']
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format

export function failureText(failure) {
    return Object.keys(failures).includes(failure) ? failures[failure] : 'Не удалось завершить проверку'
}

function readMetrics(metrics) {
    const result = {}
    for (const key of [...counters, ...volumes]) {
        const value = metrics[key]
        if (value === null && volumes.includes(key)) result[key] = null
        else if (Number.isSafeInteger(value) && value >= 0) result[key] = value
        else return null
    }
    for (const key of delays) {
        const value = metrics[key]
        if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return null
        result[key] = value
    }
    if (![30, 60].includes(metrics.hz) || metrics.elapsedMs <= 0) return null
    return result
}

function readStages(source) {
    const result = {}
    for (const key of Object.keys(stages)) {
        const value = source[key]
        if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) result[key] = value
    }
    return result
}

function readIce(ice) {
    if (!ice || typeof ice.complete !== 'boolean'
        || !Number.isSafeInteger(ice.host) || ice.host < 0
        || !Number.isSafeInteger(ice.srflx) || ice.srflx < 0) return null
    const result = { complete: ice.complete, host: ice.host, srflx: ice.srflx }
    if (Number.isFinite(ice.gatheringMs) && ice.gatheringMs >= 0 && ice.gatheringMs <= Number.MAX_SAFE_INTEGER) {
        result.gatheringMs = ice.gatheringMs
    }
    for (const key of ['confirmed', 'sendErrors', 'applied', 'applyErrors']) {
        if (Number.isSafeInteger(ice[key]) && ice[key] >= 0) result[key] = ice[key]
    }
    if (Number.isInteger(ice.errorCode) && ice.errorCode >= 300 && ice.errorCode <= 701) result.errorCode = ice.errorCode
    return result
}

function readDiagnostic(diagnostic) {
    if (!diagnostic || !Object.hasOwn(steps, diagnostic.step)) return null
    const { step, code, elapsedMs } = diagnostic
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null
    return { step, code: errorCodes.includes(code) ? code : 'unknown', elapsedMs }
}

export function getBrowserInfo() {
    const ua = navigator.userAgent
    const platform = Object.keys(platforms).find(name => platforms[name].test(ua)) ?? null
    const browser = Object.keys(browsers).find(name => browsers[name].test(ua)) ?? null
    const version = browser ? Number(browsers[browser].exec(ua)[1]) : null
    return { platform, browser, version }
}

export function createPhoneReport({ side, role, network, stun, stages, ice, metrics, failure = null, diagnostic }) {
    const { platform, browser, version } = getBrowserInfo()
    return {
        side, role, network, stun, platform, browser, version, failure,
        stages: readStages(stages),
        diagnostic: readDiagnostic(diagnostic),
        ice: readIce(ice),
        metrics: metrics ? readMetrics(metrics) : null
    }
}

function readPhoneReport(data, local) {
    if (data?.side !== 'phone' || data.role !== (local.role === 'host' ? 'guest' : 'host')
        || data.stun !== local.stun || data.failure !== null || !data.metrics || !data.stages
        || !Object.keys(networks).includes(data.network)) return null

    const { platform, browser, version, role, network, stun } = data
    if (platform !== null && !Object.keys(platforms).includes(platform)) return null
    if (browser === null ? version !== null : !Object.keys(browsers).includes(browser)
        || !Number.isInteger(version) || version < 0 || version > 999) return null

    const metrics = readMetrics(data.metrics)
    const completed = readStages(data.stages)
    const directoryStage = role === 'host' ? 'publishMs' : 'searchMs'
    if (!metrics || !('relayMs' in completed) || !(directoryStage in completed)
        || !('signalingMs' in completed) || !('directMs' in completed)) return null
    return {
        side: 'phone', role, network, stun, platform, browser, version, failure: null,
        stages: completed, ice: readIce(data.ice), metrics
    }
}

function formatMetrics(m) {
    const seconds = m.elapsedMs / 1000
    const bytes = value => value === null ? 'нет данных' : number(value) + ' Б'
    return [
        `Синтетический поток · ${number(seconds)} с · цель ${m.hz} Гц`,
        `Отправлено ${number(m.sent)} (${number(m.sent / seconds)} Гц), получено ${number(m.received)} (${number(m.received / seconds)} Гц)`,
        m.rttSamples
            ? `RTT · среднее ${number(m.meanRttMs)} мс · мин–макс ${number(m.minRttMs)}–${number(m.maxRttMs)} мс · замеров ${m.rttSamples}`
            : 'RTT · нет замеров',
        `Снимков недостаёт до последнего номера ${number(m.missing)}, опоздало ${number(m.late)}`,
        `Максимальная пауза в приёме свежих снимков ${number(m.maxGapMs)} мс`,
        `Пропуски таймера ${number(m.skipped)}, пропуски отправки ${number(m.throttled)}`,
        `Пик очереди снимков ${bytes(m.peakBufferedBytes)}`,
        `Приложение ↑ ${bytes(m.sentBytes)} ↓ ${bytes(m.receivedBytes)}`,
        `Транспорт WebRTC по последнему опросу ↑ ${bytes(m.transportSentBytes)} ↓ ${bytes(m.transportReceivedBytes)}`
    ]
}

export function formatPhoneReport(report) {
    const { side, role, platform, browser, version, network, stun, failure, ice, metrics } = report
    const device = side === 'pc' ? 'ПК' : 'Телефон'
    const agent = browser ? `${browser} ${version}` : 'браузер не определён'
    const lines = [
        `${device} · ${role === 'host' ? 'хост' : 'гость'} · ${platform ?? 'ОС не определена'} · ${agent}`,
        `${networks[network]} · STUN ${stun ? 'включён' : 'выключен'}`,
        failure ? failureText(failure) : 'Проверка завершена'
    ]
    const completed = Object.keys(report.stages)
    if (failure) lines.push('Последний пройденный этап — ' + (stages[completed[completed.length - 1]] ?? 'нет'))
    for (const key of completed) lines.push(`${stages[key]} · ${number(report.stages[key])} мс`)
    if (report.diagnostic) {
        const { step, code, elapsedMs } = report.diagnostic
        lines.push(`Сбой · ${steps[step]} · ${code} · с начала этапа ${number(elapsedMs)} мс`)
    }
    if (ice) {
        const status = ice.complete ? 'сбор завершён' : failure ? 'сбор прерван' : 'сбор не завершён'
        const duration = ice.gatheringMs === undefined ? '' : ` · ${number(ice.gatheringMs)} мс`
        lines.push(`Локальные кандидаты ICE · host ${ice.host} · srflx ${ice.srflx} · ${status}${duration}`)
        if (ice.confirmed !== undefined && ice.applied !== undefined) {
            lines.push(`Trickle ICE · реле подтвердило ${ice.confirmed} · применено от участника ${ice.applied}`)
            if (ice.sendErrors || ice.applyErrors) {
                lines.push(`Ошибки ICE · при отправке ${ice.sendErrors ?? 0} · при применении ${ice.applyErrors ?? 0}`)
            }
        }
        if (ice.errorCode !== undefined) lines.push(`Первая ошибка ICE · icecandidateerror ${ice.errorCode}`)
    }
    if (metrics) lines.push('', ...formatMetrics(metrics))
    return lines.join('\n')
}

export function createReportExchange({ side, sendEvent, onPhoneReport }) {
    let local, timer, resolve
    let requested = false
    let sent = false
    let received = false
    let closed = false

    function close() {
        closed = true
        clearTimeout(timer)
        resolve?.(received)
    }

    function send(message) {
        if (!sendEvent(JSON.stringify(message))) close()
    }

    function sendWhenReady() {
        if (!requested || !local || sent) return
        sent = true
        send({ type: 'phoneReport', report: local })
    }

    function receive(message) {
        if (closed || !message) return
        if (side === 'phone') {
            if (message.type === 'requestReport') {
                requested = true
                sendWhenReady()
            } else if (sent && message.type === 'reportAck') {
                received = true
                send({ type: 'reportReceived' })
                close()
            }
        } else if (local && !received && message.type === 'phoneReport') {
            const report = readPhoneReport(message.report, local)
            if (!report) return
            onPhoneReport(report)
            received = true
            send({ type: 'reportAck' })
        } else if (received && message.type === 'reportReceived') {
            close()
        }
    }

    async function deliver(report) {
        if (closed || local || report.failure || !report.metrics) return false
        local = report
        return new Promise(complete => {
            resolve = complete
            timer = setTimeout(close, 5000)
            if (side === 'pc') send({ type: 'requestReport' })
            else sendWhenReady()
        })
    }

    return { receive, deliver, close }
}
