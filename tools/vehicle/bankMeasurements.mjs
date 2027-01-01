import { measurePcm16 } from './spectrum.mjs'

function gainDirection(event, parameter) {
    const isGain = curve => curve.param === parameter && curve.property === 0
    const curve = event.groupCurves?.find(isGain) ?? event.curves?.find(isGain)
    if (!curve?.points.length) return 0
    return Math.sign(curve.points.at(-1)[1] - curve.points[0][1])
}

function modeOf(event, name) {
    if (/(?:^|_)(?:off)?idle(?:_|\s|$)/i.test(name)) return 'idle'
    const direction = gainDirection(event, 'throttle')
    if (direction) return direction > 0 ? 'on' : 'off'
    const [low, high] = event.throttle
    if (low > 0 && high === 1) return 'on'
    if (low === 0 && high < 1) return 'off'
    if (/(?:^|_)(?:off|coast\d*)(?:_|$)/i.test(name)) return 'off'
    if (/(?:^|_)on(?:_|$)/i.test(name)) return 'on'
}

function sourceOf(event, name, shared, front) {
    if (/(?:^|_)(?:exh|exhaust)(?:_|$)/i.test(name)) return 'exhaust'
    if (shared) return 'engine'
    if (event.event === 'engine_int') return 'cabin'
    if (front && gainDirection(event, 'Event Cone Angle') === -front) return 'exhaust'
    return 'exterior'
}

function estimateRpm(power, hz, cylinders, reference, rpm) {
    const [low, high] = reference ? [reference * .91, reference * 1.09] : rpm
    if (!(low >= 0 && high > low && high <= 100000)) return

    let maximum = 0
    let best
    for (let candidate = Math.max(1, Math.ceil(low)); candidate <= high; candidate++) {
        const firing = candidate * cylinders / 120
        let score = 0
        for (let i = 1; i <= 20; i++) {
            const frequency = i * firing / 2
            if (frequency < 20) continue
            const bin = frequency / hz
            const k = Math.floor(bin)
            if (k + 1 >= power.length) break
            const value = power[k] * (k + 1 - bin) + power[k + 1] * (bin - k)
            score += value ** .35 * (i % 2 ? .7 : 1)
        }
        if (score > maximum) {
            maximum = score
            best = candidate
        }
    }
    return best
}

function phaseDegrees({pcm, sampleRate, channels}, firing) {
    const frames = pcm.length / (2 * channels)
    const length = Math.min(Math.floor(frames / 2), Math.floor(sampleRate * .3))
    const step = 2 * Math.PI * firing / sampleRate
    function phase(start) {
        let re = 0
        let im = 0
        for (let i = start; i < start + length; i++) {
            let value = 0
            for (let c = 0; c < channels; c++) value += pcm.readInt16LE(2 * (i * channels + c))
            re += value * Math.cos(step * i)
            im -= value * Math.sin(step * i)
        }
        return Math.atan2(im, re)
    }
    const delta = phase(0) - phase(frames - length) - step * frames
    return Math.atan2(Math.sin(delta), Math.cos(delta)) * 180 / Math.PI
}

function harmonicPower(power, hz, firing) {
    const orders = Array(6).fill(0)
    let total = 0
    let harmonic = 0
    for (let i = Math.ceil(20 / hz); i < power.length && i * hz < 12000; i++) {
        const frequency = i * hz
        total += power[i]
        const order = Math.round(2 * frequency / firing)
        if (order > 0 && Math.abs(frequency - order * firing / 2) < 3) {
            if (order % 2 === 0) harmonic += power[i]
            if (order <= orders.length) orders[order - 1] += power[i]
        }
    }
    const percent = value => Number((100 * value / total).toFixed(4))
    return { harmonicPct: percent(harmonic), halfOrderPct: orders.map(percent) }
}

function analyzeLoop(sample, placements, cylinders) {
    const { pcm, sampleRate, channels } = sample
    const frames = pcm.length / (2 * channels)
    const size = frames >= 32768 ? 32768 : frames >= 16384 ? 16384 : 8192
    const spectrum = measurePcm16(pcm, sampleRate, channels, size)
    if (!spectrum) return
    const { levels: { peaksHz, rmsDb, midDb }, power } = spectrum
    if (!peaksHz.length || !Number.isFinite(midDb)) return

    const reference = placements.find(event => event.referenceRpm > 0)?.referenceRpm
    const hz = sampleRate / size
    const measured = estimateRpm(power, hz, cylinders, reference, placements[0].rpm)
    if (!measured) return
    const firing = measured * cylinders / 120
    return {
        label: reference ?? null, measured, peaksHz: peaksHz.map(value => value.toFixed(1)).join(' '),
        rmsDb: Number(rmsDb.toFixed(4)), '400-1000': Number(midDb.toFixed(4)),
        phaseDeg: Number(phaseDegrees(sample, firing).toFixed(4)), ...harmonicPower(power, hz, firing)
    }
}

export function measureBank(samples, events, cylinders) {
    const rows = []
    const skipped = []
    const loops = events.filter(item => item.loop === -1 && ['engine_int', 'engine_ext'].includes(item.event))
    const frontSamples = new Set(samples.filter(s => /(?:^|_)front(?:_|$)/i.test(s.name)).map(s => s.index))
    const front = loops.find(item => item.event === 'engine_ext' && frontSamples.has(item.index))
    const direction = front ? gainDirection(front, 'Event Cone Angle') : 0
    for (const sample of samples) {
        const { index, name } = sample
        const skip = reason => skipped.push({ index, name, reason })
        const placements = loops.filter(item => item.index === index)
        if (!placements.length) {
            skip(events.some(item => item.index === index) ? 'Нет непрерывной петли двигателя' : 'Нет привязки к двигателю')
            continue
        }
        if (/(?:^|_)limiter\d*(?:_|\s|$)/i.test(name)) {
            skip('Ограничитель оборотов')
            continue
        }
        if (/^(?:turbo|noise|als backfires)(?:_|\s|$)/i.test(name)) {
            skip('Отдельный эффект двигателя')
            continue
        }
        const shared = new Set(placements.map(item => item.event)).size > 1
        const groups = new Map()
        for (const placement of placements) {
            const mode = modeOf(placement, name)
            if (!mode) {
                skip('Не определён режим газа для ' + placement.group)
                continue
            }
            const source = sourceOf(placement, name, shared, direction)
            groups.set(mode === 'idle' ? 'idle' : source + '-' + mode, source)
        }
        if (!groups.size) continue
        const metrics = analyzeLoop(sample, placements, cylinders)
        if (!metrics) {
            skip('Не удалось измерить спектр или обороты')
            continue
        }
        for (const [group, source] of groups) {
            const prefix = group === 'idle' && name.split('_')[0].toLowerCase() !== source ? source + '_' : ''
            rows.push({ index, name: prefix + name, group, ...metrics })
        }
    }
    const exteriorIdle = rows.filter(row => row.group === 'idle' && /^exterior_idle_ext$/i.test(row.name))
    const selected = []
    for (const row of rows) {
        if (row.group === 'idle' && /^exterior_idle_int$/i.test(row.name)
            && exteriorIdle.some(other => other.measured === row.measured)) {
            skipped.push({
                index: row.index, name: row.name.slice('exterior_'.length),
                reason: 'Для тех же оборотов снаружи выбрана петля Idle_Ext'
            })
            continue
        }
        selected.push(row)
    }
    return { rows: selected, skipped }
}
