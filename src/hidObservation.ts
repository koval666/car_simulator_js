const phaseNames = {
    before: 'До открытия',
    during: 'При открытом WebHID',
    after: 'После закрытия',
}
type Phase = keyof typeof phaseNames
const intervalLimit = 64

function readGamepads() {
    try {
        return Array.from(navigator.getGamepads()).filter((pad): pad is Gamepad => !!pad?.connected)
    } catch {
        return null
    }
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

export function createHidObservation() {
    const intervals: Interval[] = []
    let phase: Phase | undefined
    let omitted = 0

    function poll() {
        if (!phase || document.hidden) return
        const pads = readGamepads()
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
        return Object.entries(phaseNames).map(([key, label]) => {
            const latest = intervals.filter(interval => interval.phase === key).at(-1)
            const change = latest?.gamepadsChanged ? ' · список изменился' : ''
            return `${label} · ${describeInterval(latest)}${change}`
        }).join('\n')
    }

    return {
        begin() {
            intervals.length = 0
            omitted = 0
            phase = 'before'
            poll()
        },
        opened() {
            if (!phase || phase === 'during') return
            phase = 'during'
            poll()
        },
        closed() {
            if (!phase || phase === 'after') return
            phase = 'after'
            poll()
        },
        poll, snapshot, summary,
    }
}
