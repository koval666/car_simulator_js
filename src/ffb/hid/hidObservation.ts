import { gamepadIdentity, readGamepads } from '../../input/gamepad'
import type { ProfileObservation } from '../../input/wheel/wheelInput'

const phaseNames = {
    before: 'До открытия',
    during: 'При открытом WebHID',
    after: 'После закрытия',
    disconnected: 'Руль исчез из Gamepad',
    reconnected: 'Руль снова виден в Gamepad',
}
type Phase = keyof typeof phaseNames
const intervalLimit = 64

function composition(pads: Gamepad[]) {
    return JSON.stringify(pads.map(gamepadIdentity).sort())
}

function describeComparison(value: boolean | null) {
    if (value === null) return 'нет данных'
    return value ? 'да' : 'нет'
}

function startMeasurement(pad: Gamepad) {
    return {
        index: pad.index,
        id: pad.id,
        mapping: pad.mapping,
        axes: pad.axes.map(value => ({ min: value, max: value })),
        initialButtons: pad.buttons.map(button => button.pressed),
        changedButtons: new Set<number>(),
    }
}

type Measurement = ReturnType<typeof startMeasurement>
type Interval = {
    phase: Phase
    samples: number
    gamepadsChanged: boolean
    gamepads: Measurement[] | null
}

function sameDevices(previous: Measurement[] | null, pads: Gamepad[] | null) {
    if (!previous || !pads) return previous === pads
    return previous.length === pads.length && previous.every((device, i) => {
        const pad = pads[i]
        return device.index === pad.index && device.id === pad.id && device.mapping === pad.mapping
            && device.axes.length === pad.axes.length && device.initialButtons.length === pad.buttons.length
    })
}

function measure(device: Measurement, pad: Gamepad) {
    pad.axes.forEach((value, i) => {
        const axis = device.axes[i]
        axis.min = Math.min(axis.min, value)
        axis.max = Math.max(axis.max, value)
    })
    pad.buttons.forEach((button, i) => {
        if (button.pressed !== device.initialButtons[i]) device.changedButtons.add(i)
    })
}

function describeInterval(interval?: Interval) {
    if (!interval) return 'нет замеров'
    const pads = interval.gamepads
    if (!pads) return 'Gamepad API недоступен'
    if (!pads.length) return 'нет видимых устройств'

    const axes = pads.flatMap(pad => pad.axes).filter(axis => axis.max - axis.min >= 0.01)
    const buttons = pads.reduce((sum, pad) => sum + pad.changedButtons.size, 0)
    return `устройств ${pads.length} · изменилось осей ${axes.length}, кнопок ${buttons}`
}

export function createHidObservation(profile: ProfileObservation) {
    const intervals: Interval[] = []
    let phase: Phase | undefined
    let omitted = 0
    let interruption = ''
    let baseline: { index: number, devices: string } | undefined
    let reconnection: {
        indexBefore: number
        indexAfter: number
        sameDevices: boolean
        profile: ReturnType<ProfileObservation['compare']>
    } | undefined

    function interrupt() {
        interruption ||= 'Наблюдение прервано. Для проверки возврата начните диагностику заново.'
    }

    function observeWheel(pads: Gamepad[] | null) {
        if (interruption) return
        if (!pads) {
            interruption = 'Gamepad API недоступен. Проверка возврата остановлена.'
            return
        }

        const matches = pads.filter(profile.isSteeringDevice)
        if (matches.length > 1) {
            interruption = 'Несколько одинаковых устройств. Однозначно определить руль нельзя.'
            return
        }

        const wheel = matches[0]
        if (reconnection) {
            if (!wheel || wheel.index !== reconnection.indexAfter) {
                interruption = 'После возврата руль снова исчез или сменил индекс. Показаны результаты первого возврата.'
            }
            return
        }
        if (!baseline) {
            if (!wheel) {
                interruption = 'Назначенный руль не найден. Проверьте назначение и повторите диагностику.'
            } else if (phase === 'after') {
                baseline = { index: wheel.index, devices: composition(pads) }
            }
            return
        }

        if (phase === 'after' && !wheel) phase = 'disconnected'
        if (phase === 'disconnected' && wheel) {
            phase = 'reconnected'
            reconnection = {
                indexBefore: baseline.index,
                indexAfter: wheel.index,
                sameDevices: baseline.devices === composition(pads),
                profile: profile.compare(),
            }
        }
    }

    function describeReconnection() {
        if (reconnection) {
            const { indexBefore, indexAfter, sameDevices, profile } = reconnection
            return [
                `Руль #${indexBefore} → #${indexAfter} · тот же состав устройств — ${describeComparison(sameDevices)}.`,
                `Назначения и калибровка без изменений · в игре — ${describeComparison(profile.activeUnchanged)}, в хранилище — ${describeComparison(profile.savedUnchanged)}.`,
                `Сохранённый профиль совпадает с действующим — ${describeComparison(profile.savedMatchesActive)}.`,
                interruption || 'Повторите ручную проверку. Скачайте протокол до повторного подтверждения управления.',
            ].join('\n')
        }
        if (interruption) return interruption
        if (phase === 'after') return 'Проверьте ввод. Если всё работает, с нажатой Torque Off штатно выключите базу и дождитесь сообщения об исчезновении руля.'
        if (phase === 'disconnected') return 'Руль исчез. Оставьте Torque Off нажатой и штатно включите базу. Дождитесь возврата руля.'
        return ''
    }

    function poll() {
        if (!phase || document.hidden) return
        const pads = readGamepads()
        observeWheel(pads)
        if (interruption && (phase === 'disconnected' || phase === 'reconnected')) return
        const last = intervals.at(-1)
        const gamepadsChanged = !!last && !sameDevices(last.gamepads, pads)
        if (!last || last.phase !== phase || gamepadsChanged) {
            if (intervals.length === intervalLimit) {
                intervals.shift()
                omitted++
            }
            intervals.push({ phase, samples: 1, gamepadsChanged, gamepads: pads?.map(startMeasurement) ?? null })
            return
        }

        last.samples++
        if (pads && last.gamepads) last.gamepads.forEach((device, i) => measure(device, pads[i]))
    }

    function snapshot() {
        if (!phase) return null
        return {
            omitted,
            reconnection: reconnection ?? null,
            interruption: interruption || null,
            intervals: intervals.map(({ phase, samples, gamepadsChanged, gamepads }) => ({
                phase, samples, gamepadsChanged,
                gamepads: gamepads?.map(device => ({
                    index: device.index,
                    id: device.id,
                    mapping: device.mapping,
                    axes: device.axes.map(axis => ({ ...axis })),
                    buttons: device.initialButtons.length,
                    changedButtons: [...device.changedButtons],
                })) ?? null,
            })),
        }
    }

    function summary() {
        if (!phase) return ''
        const lines = Object.entries(phaseNames).map(([key, label]) => {
            const latest = intervals.filter(interval => interval.phase === key).at(-1)
            if (!latest && (key === 'disconnected' || key === 'reconnected')) return ''
            const change = latest?.gamepadsChanged ? ' · список изменился' : ''
            return `${label} · ${describeInterval(latest)}${change}`
        })
        return [...lines, describeReconnection()].filter(Boolean).join('\n')
    }

    return {
        begin() {
            intervals.length = 0
            omitted = 0
            interruption = ''
            baseline = undefined
            reconnection = undefined
            phase = 'before'
            poll()
        },
        opened() {
            if (phase !== 'before') return
            phase = 'during'
            poll()
        },
        closed(manual: boolean) {
            if (phase !== 'during' && phase !== 'before') return
            if (!manual || phase !== 'during') interrupt()
            phase = 'after'
            poll()
        },
        interrupt, poll, snapshot, summary,
    }
}
