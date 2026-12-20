import { VirtualWheel, virtualEffectDurationMs } from './virtualWheel'

export type VirtualWheelPoint = {
    timeMs: number
    event: string
    magnitude: number
    output: number
    playing: boolean
    connected: boolean
    expiresMs: number | null
}

type Metrics = {
    t0: number | null
    tUSB: number | null
    tA: number | null
    tE: number | null
    tM: null
}

export type VirtualWheelScenario = {
    id: string
    title: string
    assumptions: string
    result: string
    points: readonly VirtualWheelPoint[]
    metrics: Metrics
}

type Command = number | 'Start' | 'Stop'
type Packet = { command: Command, queuedMs: number, session: number }
type Action = Command | { queue: Command } | 'freeze' | 'deliver' | 'disconnect' | 'reconnect' | 'end'
type Step = [timeMs: number, action: Action]
type Scenario = {
    id: string
    title: string
    assumptions: string
    steps: Step[]
    mode?: 'hold'
    guard?: 'age' | 'session'
}

const maxQueueAgeMs = 30
const initial: Step[] = [[0, 3000], [5, 'Start']]
const freeze: Step[] = [...initial, [15, 'freeze']]
const late: Step[] = [...initial, [10, { queue: 'Start' }], [15, 'freeze'], [45, 'deliver']]
const reconnect: Step[] = [
    ...initial, [10, { queue: -2000 }], [11, { queue: 'Start' }],
    [15, 'disconnect'], [30, 'reconnect'], [35, 'deliver'], [40, 'deliver'],
]

function commandName(command: Command) {
    if (typeof command !== 'number') return command
    return command > 0 ? `+${command}` : String(command)
}

function describePlayback(points: VirtualWheelPoint[], { t0, tUSB, tA, tE }: Metrics) {
    const last = points.at(-1)!
    if (last.playing) {
        return `К концу наблюдения в ${last.timeMs} мс эффект ещё активен. Выход ${commandName(last.output)}.`
    }
    if (tE === null) return 'Эффект не запускался.'

    if (t0 !== null) {
        const resumed = points.find((point, i) =>
            point.timeMs > t0 && point.output !== 0 && points[i - 1]?.output === 0)
        if (resumed) {
            return `В ${resumed.timeMs} мс выход снова стал ненулевым (${commandName(resumed.output)}). Эффект завершился в ${tE} мс.`
        }
        if (tUSB !== tA) {
            return `Последний пакет отклонён в ${tUSB} мс. С ${tE} мс выход оставался нулевым.`
        }
        return `Эффект завершился в ${tE} мс, через ${tE - t0} мс после остановки обновлений.`
    }

    if (tA !== null && tA > tE) {
        return `Эффект завершился в ${tE} мс. Запись в ${tA} мс изменила величину в памяти, выход остался нулевым.`
    }
    return `Эффект завершился в ${tE} мс. В памяти осталось ${commandName(last.magnitude)}, на выходе ноль.`
}

function runScenario({ id, title, assumptions, steps, mode, guard }: Scenario): VirtualWheelScenario {
    const wheel = new VirtualWheel(mode)
    const points: VirtualWheelPoint[] = []
    const metrics: Metrics = { t0: null, tUSB: null, tA: null, tE: null, tM: null }
    const queue: Packet[] = []
    let session = 1
    let frozen = false

    function record(timeMs: number, event: string) {
        const state = wheel.snapshot(timeMs)
        if (state.playing) metrics.tE = null
        else if (points.at(-1)?.playing) metrics.tE = timeMs
        points.push({ timeMs, event, ...state })
    }

    function deliver(timeMs: number, packet: Packet) {
        const { command, queuedMs } = packet
        const name = commandName(command)
        metrics.tUSB = timeMs
        if (guard === 'age' && timeMs - queuedMs > maxQueueAgeMs) {
            record(timeMs, `${name} отклонён по возрасту`)
            return
        }
        if (guard === 'session' && packet.session !== session) {
            record(timeMs, `Старый сеанс, пакет ${name} отклонён`)
            return
        }

        if (command === 'Start') wheel.start(timeMs)
        else if (command === 'Stop') wheel.stop(timeMs)
        else wheel.setMagnitude(timeMs, command)

        metrics.tA = timeMs
        const event = typeof command === 'number' ? `Задано ${name}` : name
        record(timeMs, queuedMs === timeMs ? event : `${event} из очереди`)
    }

    const timeline: Step[] = [...steps, [80, 'end']]
    for (const [timeMs, action] of timeline) {
        const expiresMs = points.at(-1)?.expiresMs
        if (expiresMs != null && expiresMs <= timeMs) record(expiresMs, 'Истёк срок эффекта')

        switch (action) {
            case 'freeze':
                frozen = true
                metrics.t0 = timeMs
                record(timeMs, 'Страница зависла')
                break
            case 'disconnect':
                wheel.disconnect(timeMs)
                metrics.t0 = timeMs
                record(timeMs, 'USB отключён')
                break
            case 'reconnect':
                wheel.reconnect(timeMs)
                session++
                record(timeMs, 'USB подключён, новый сеанс')
                break
            case 'deliver': {
                const packet = queue.shift()
                if (!packet) throw new Error('В очереди нет команды')
                deliver(timeMs, packet)
                break
            }
            case 'end':
                record(timeMs, 'Конец наблюдения')
                break
            default:
                if (frozen) throw new Error('Зависшая страница не может создавать команды')
                if (typeof action === 'object') {
                    queue.push({ command: action.queue, queuedMs: timeMs, session })
                    record(timeMs, `В очереди ${commandName(action.queue)}`)
                } else {
                    deliver(timeMs, { command: action, queuedMs: timeMs, session })
                }
        }
    }

    const result = describePlayback(points, metrics)
    return { id, title, assumptions, result, points, metrics }
}

const scenarios: Scenario[] = [
    {
        id: 'freeze',
        title: 'Зависание страницы',
        assumptions: `Один цикл длится ${virtualEffectDurationMs} мс от приёма Start. База ведёт отсчёт независимо от страницы.`,
        steps: freeze,
    },
    {
        id: 'hold',
        title: 'Удержание значения',
        assumptions: 'База игнорирует Duration и сохраняет выход до Stop или потери связи. USB остаётся подключённым.',
        steps: freeze,
        mode: 'hold',
    },
    {
        id: 'magnitude',
        title: 'Изменение величины',
        assumptions: 'Новая величина сразу меняет активный выход. Срок остаётся прежним. Запись после истечения не запускает эффект.',
        steps: [...initial, [15, -2000], [35, 3000]],
    },
    {
        id: 'restart',
        title: 'Повторный Start',
        assumptions: 'Каждый Start начинает отсчёт заново с загруженной величиной. Предыдущий срок заменяется.',
        steps: [...initial, [15, 'Start']],
    },
    {
        id: 'stop',
        title: 'Явная остановка',
        assumptions: 'Stop сразу завершает воспроизведение. Величина остаётся в памяти до новой записи или отключения.',
        steps: [...initial, [15, 'Stop']],
    },
    {
        id: 'late',
        title: 'Поздний Start',
        assumptions: 'Очередь работает после зависания. База принимает поздний Start и вновь воспроизводит сохранённую величину.',
        steps: late,
    },
    {
        id: 'rejected',
        title: 'Отказ просроченному Start',
        assumptions: `Условная защита базы отклоняет команды старше ${maxQueueAgeMs} мс. Метка времени постановки в очередь есть только в модели.`,
        steps: late,
        guard: 'age',
    },
    {
        id: 'reconnect',
        title: 'Возврат связи',
        assumptions: 'Обрыв USB очищает блок. После подключения база отвергает старые пакеты по условной метке сеанса.',
        steps: reconnect,
        guard: 'session',
    },
    {
        id: 'stale',
        title: 'Старый сеанс',
        assumptions: 'Обрыв USB очищает блок, но очередь сохраняется. Новый сеанс принимает старые величину и Start без проверки.',
        steps: reconnect,
    },
]

export const virtualWheelScenarios: readonly VirtualWheelScenario[] = scenarios.map(runScenario)
