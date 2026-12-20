import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { describeBlockLoad } from './simucubeConstantForce'

type Fields = Record<string, unknown>

const reference92b4ecc = '8cfdd8093257c942a7233dff78843c81dba7fcefe851d59d3b53cf6d9fac8d18'

function describeCollections(collections: unknown) {
    if (!Array.isArray(collections)) return 'Структура отчётов отсутствует.'
    const data = new TextEncoder().encode(JSON.stringify(collections))
    return bytesToHex(sha256(data)) === reference92b4ecc
        ? 'Структура отчётов совпадает с записью 92b4ecc6fd23.'
        : 'Структура или порядок полей отличается от записи 92b4ecc6fd23.'
}

function record(value: unknown): value is Fields {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function reason(value: unknown) {
    return typeof value === 'string' && value ? ' · ' + value.slice(0, 240).replace(/\s+/g, ' ') : ''
}

function describeProbe(probe: unknown) {
    if (!record(probe)) return 'Выделение блока · запрос не зафиксирован.'

    const allocationOnly = probe.mode === 'allocationOnly'
    if (!allocationOnly && probe.mode !== undefined && probe.mode !== 'writeZero') return 'Неизвестный режим проверки.'
    const stages = allocationOnly ? ['allocate', 'readBlock', 'release'] : ['allocate', 'readBlock', 'writeZero', 'release']
    const exchanges = Array.isArray(probe.exchanges) ? probe.exchanges : []
    const block = probe.block
    const reply = probe.blockLoad
    const decoded = Array.isArray(reply) ? describeBlockLoad(reply) : undefined
    const allocated = count(block) && decoded?.block === block
    let previous = 0
    const results = exchanges.slice(0, stages.length).map((_, index) => {
        const stage = stages[index]
        const item: unknown = exchanges[index]
        if (!record(item) || item.stage !== stage) return stage + ' — нет подтверждения'
        if (item.late) return stage + ' — поздний ответ'
        if (item.browserResult === 'rejected') return stage + ' — отказ' + reason(item.error)
        if (item.browserResult !== 'fulfilled') return stage + ' — нет результата'
        if (typeof item.startedMs !== 'number' || typeof item.completedMs !== 'number'
            || !Number.isFinite(item.completedMs) || item.startedMs < previous || item.completedMs < item.startedMs) {
            return stage + ' — не подтверждён порядок по времени'
        }
        previous = item.completedMs
        return ''
    }).filter(Boolean)
    const complete = probe.state === 'completed' && exchanges.length === stages.length && !results.length && allocated
    const operation = allocationOnly ? 'запрос освобождения без передачи величины' : 'запись нуля и запрос освобождения'
    return [
        allocationOnly ? 'Только выделение блока' : 'Проверка записи нуля',
        typeof probe.torqueOffReportedPressed === 'boolean' &&
            'Torque Off со слов пользователя · ' + (probe.torqueOffReportedPressed ? 'нажата' : 'отпущена'),
        decoded?.status !== undefined && `PID Block Load · статус ${decoded.status}, доступно по отчёту ${decoded.availableBytes} байт.`,
        decoded?.error !== probe.reason && decoded?.error,
        complete ? `Блок ${block} · браузер завершил ${operation}.`
            : 'Обмен не подтверждён' + reason(probe.state) + reason(probe.reason),
        !allocated && 'Нет корректного подтверждения выделения блока.',
        ...results,
        exchanges.length > stages.length && 'Зафиксированы дополнительные операции.',
        exchanges.length ? 'Освобождение блока не подтверждено. Не повторяйте запись.' : 'Запросы не зафиксированы.',
    ].filter(Boolean).join('\n')
}

function describeSession(session: Fields) {
    const { phase, closeReason, input2Count, input4Count, invalidInputCount, pidPool } = session
    const pool = record(pidPool) && pidPool.state === 'received' ? pidPool.pool : null
    const received = record(pool) && count(pool.ramPoolBytes) && count(pool.maxSimultaneousEffects)
    const matchesPool = received && pool.ramPoolBytes === 65535 && pool.maxSimultaneousEffects === 13 &&
        pool.deviceManaged === true && pool.sharedBlocks === true && pool.includesReportId === true
    const opened = typeof session.openedAt === 'string' ? Date.parse(session.openedAt) : NaN
    const closed = typeof session.closedAt === 'string' ? Date.parse(session.closedAt) : NaN
    return [
        phase === 'closed' && closeReason === 'user' && opened <= closed && !session.error
            ? 'WebHID · закрыт пользователем.' : 'Штатное закрытие не подтверждено' + reason(phase) + reason(closeReason),
        session.error && 'Ошибка WebHID' + reason(session.error),
        session.disconnected && 'Зафиксировано отключение WebHID.',
        `Input 2 · ${count(input2Count) ? input2Count : '?'} / Input 4 · ${count(input4Count) ? input4Count : '?'}`,
        input2Count === 0 && 'Нет отчётов Input 2 для оценки состояния PID.',
        input4Count === 0 && 'Не зафиксированы отчёты Input 4.',
        invalidInputCount !== 0 && 'Неверный размер отчётов · ' + (count(invalidInputCount) ? invalidInputCount : 'нет счётчика'),
        session.playbackObserved === true && 'Зафиксировано воспроизведение эффекта!',
        session.playbackObserved !== true && session.playbackObserved !== false && 'Нет данных о воспроизведении.',
        received ? `PID Pool · ${pool.ramPoolBytes} байт, до ${pool.maxSimultaneousEffects} эффектов.`
            : 'Чтение PID Pool не подтверждено' + (record(pidPool) ? reason(pidPool.state) + reason(pidPool.reason) : ''),
        received && !matchesPool && 'Параметры или формат PID Pool отличаются от записи 92b4ecc6fd23.',
        received && `Номер отчёта · ${comparison(pool.includesReportId)}, управление базой · ${comparison(pool.deviceManaged)}, общие блоки · ${comparison(pool.sharedBlocks)}.`,
        describeProbe(session.blockProbe),
    ].filter(Boolean).join('\n')
}

const phases = ['before', 'during', 'after', 'disconnected', 'reconnected']
const labels = ['До открытия', 'При открытом WebHID', 'После закрытия', 'Исчезновение руля', 'После возврата']

function describeActivity(interval: Fields) {
    if (!count(interval.samples) || !interval.samples) return 'нет замеров'
    if (!Array.isArray(interval.gamepads)) return 'Gamepad недоступен'
    if (!interval.gamepads.length) return 'нет устройств'
    let axes = 0
    let buttons = 0
    for (const pad of interval.gamepads) {
        if (!record(pad) || !Array.isArray(pad.axes) || !Array.isArray(pad.changedButtons)
            || !count(pad.buttons)) return 'неполные данные устройств'
        for (const axis of pad.axes) {
            if (!record(axis) || typeof axis.max !== 'number' || typeof axis.min !== 'number'
                || !(axis.min >= -1 && axis.min <= axis.max && axis.max <= 1)) return 'ошибка диапазона осей'
            if (axis.max - axis.min >= 0.01) axes++
        }
        for (const button of pad.changedButtons) {
            if (!count(button) || button >= pad.buttons) return 'ошибка номера кнопки'
            buttons++
        }
    }
    return `${interval.samples} замеров · изменилось осей ${axes}, кнопок ${buttons}`
}

function comparison(value: unknown) {
    return value === true ? 'да' : value === false ? 'нет' : 'неизвестно'
}

function describeObservation(observation: Fields) {
    const { intervals, reconnection, interruption, omitted } = observation
    if (!Array.isArray(intervals) || !intervals.every(record)) return 'Нет корректных интервалов Gamepad.'

    const order = intervals.map(interval => typeof interval.phase === 'string' ? phases.indexOf(interval.phase) : -1)
    const lines = labels.map((label, index) => {
        const group = intervals.filter((_, i) => order[i] === index)
        const last = group.at(-1)
        if (!last) return label + ' · нет данных'
        const changes = group.length > 1 ? ' · состав менялся, показан последний интервал'
            : last.gamepadsChanged === true ? ' · список устройств изменился' : ''
        return label + ' · ' + describeActivity(last) + changes
    })
    if (order.some((phase, i) => phase < 0 || phase < order[i - 1])) lines.push('Нарушен порядок фаз Gamepad.')
    if (omitted !== 0) lines.push('Полнота истории не подтверждена. Пропущено интервалов · ' + (count(omitted) ? omitted : '?'))
    if (interruption) lines.push('Наблюдение прервано' + reason(interruption))
    if (record(reconnection) && count(reconnection.indexBefore) && count(reconnection.indexAfter)
        && order.includes(3) && order.lastIndexOf(4) > order.lastIndexOf(3)) {
        const profile = record(reconnection.profile) ? reconnection.profile : {}
        lines.push(
            `Руль #${reconnection.indexBefore} → #${reconnection.indexAfter}. Тот же состав устройств · ${comparison(reconnection.sameDevices)}.`,
            `Профиль без изменений в игре · ${comparison(profile.activeUnchanged)}, в хранилище · ${comparison(profile.savedUnchanged)}.`,
            'Сохранённый профиль совпадает с действующим · ' + comparison(profile.savedMatchesActive),
        )
    } else lines.push('Переподключение руля не подтверждено.')
    return lines.join('\n')
}

export function diagnoseProtocol(data: unknown) {
    if (!record(data) || typeof data.savedAt !== 'string' || typeof data.gameVersion !== 'string'
        || !('hidSession' in data || 'gamepadObservation' in data || 'webhid' in data)) {
        return 'Не удалось распознать ffb-protocol.json. Выберите протокол из окна «Руль».'
    }

    const { webhid, hidSession, gamepadObservation } = data
    const interfaces = record(webhid) && Array.isArray(webhid.interfaces) ? webhid.interfaces : []
    const device = interfaces[0]
    const matched = interfaces.length === 1 && record(device)
        && device.vendorId === '0x16d0' && device.productId === '0x0d60'
    return [
        'Версия игры' + reason(data.gameVersion) + reason(data.savedAt),
        matched ? 'VID/PID совпадают с Simucube 2 Pro. ' + describeCollections(device.collections)
            : 'Один интерфейс Simucube 2 Pro не подтверждён.',
        record(hidSession) ? describeSession(hidSession) : 'Нет данных о сеансе WebHID' + reason(data.diagnostics),
        record(gamepadObservation) ? describeObservation(gamepadObservation) : 'Нет наблюдений Gamepad.',
        'Активность суммарная по всем устройствам. Центр, знак и ход органов управления проверяются вручную.',
        'Протокол не подтверждает безопасность базы и не разрешает подачу усилия.',
    ].join('\n')
}
