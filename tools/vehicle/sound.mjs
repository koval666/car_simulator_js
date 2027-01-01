import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parseIni } from './data.mjs'
import { measureWave } from './spectrum.mjs'
import { analyzeSoundBank, measurementCsv } from './soundBank.mjs'

const clamp = (x, min, max) => Math.max(min, Math.min(max, x))
const round = x => Math.round(x * 1000) / 1000
const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length

function readMeasurements(csv, bankHash, cylinders) {
    const [header, ...lines] = csv.trim().split(/\r?\n/)
    const fields = header.split(',')
    if (!lines.length) throw new Error('Нет измерений двигателя')
    return lines.map((line, i) => {
        const values = line.split(',')
        const read = name => values[fields.indexOf(name)]?.trim()
        const numeric = name => Number(read(name) || NaN)
        if (fields.includes('bankSha256') && read('bankSha256') !== bankHash) {
            throw new Error('Измерения не соответствуют банку в sfx, строка ' + (i + 2))
        }
        if (fields.includes('cylinders') && numeric('cylinders') !== cylinders) {
            throw new Error('Число цилиндров не соответствует измерениям, строка ' + (i + 2))
        }
        const group = read('group')
        const idle = group === 'idle'
        const [source, mode] = idle ? [read('name')?.split('_')[0].toLowerCase(), 'off'] : (group ?? '').split('-')
        const rpm = numeric('measured')
        const peaksHz = (read('peaksHz') ?? '').split(/\s+/).map(Number)
        const halfOrderPct = read('halfOrderPct')?.split(/\s+/).map(Number)
        if (halfOrderPct && (halfOrderPct.length !== 6 || !halfOrderPct.every(p => p >= 0 && p <= 100)
            || halfOrderPct.reduce((sum, p) => sum + p, 0) > 100.001)) {
            throw new Error('Проверьте доли мощности гармоник, строка ' + (i + 2))
        }
        const rmsDb = numeric('rmsDb')
        const midDb = numeric('400-1000')
        if (values.length !== fields.length || !['engine', 'exhaust', 'cabin', 'exterior'].includes(source)
            || !['on', 'off'].includes(mode) || !(rpm > 0 && rpm <= 100000)
            || !peaksHz.every(hz => hz > 0 && hz <= 100000) || !Number.isFinite(rmsDb) || !Number.isFinite(midDb)) {
            throw new Error('Проверьте спектр двигателя, строка ' + (i + 2))
        }
        return { source, mode, idle, rpm, peaksHz, rmsDb, midDb, halfOrderPct }
    })
}

function readSources(directory) {
    const entries = existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : []
    const files = new Map()
    for (const entry of entries) {
        if (!entry.isFile()) continue
        const key = entry.name.toLowerCase()
        if (files.has(key)) throw new Error('Неоднозначное имя в sfx ' + entry.name)
        files.set(key, join(directory, entry.name))
    }
    const get = name => files.get(name.toLowerCase())
    const ini = name => get(name) && parseIni(name, () => readFileSync(get(name), 'utf8')
        .replace(/\/\/.*$/gm, '').replace(/^-+\s*$/gm, ''))
    const car = basename(dirname(directory)).toLowerCase()
    const bank = get(car + '.bank')
    const guids = get('GUIDs.txt')
    const events = []
    if (guids) {
        for (const line of readFileSync(guids, 'utf8').split(/\r?\n/)) {
            const match = line.match(/^\s*\{[\da-f-]{36}\}\s+event:\/cars\/([^/]+)\/(\S+)/i)
            if (match?.[1].toLowerCase() === car) events.push(match[2])
        }
    }
    return { get, ini, directory, bank, guids, events, names: [...files.keys()].sort() }
}

function readSamples(sources, file, source, rows, details) {
    const ini = sources.ini(file)
    const header = ini?.optional('HEADER')
    const pedal = ini?.optional('PEDAL_MIX')
    const samples = ini?.numbered('SAMPLE') ?? []
    const names = []
    for (const sample of samples) {
        const name = sample.text('FILENAME')
        const path = sources.get(name)
        const blend = sample.number('PEDALBLEND')
        const rpm = sample.number('NATURAL')
        if (!path || !/\.wav$/i.test(name) || ![-1, 1].includes(blend) || rpm <= 0) continue
        const spectrum = measureWave(path)
        if (!spectrum) continue
        names.push(name)
        rows.push({ source, mode: blend > 0 ? 'on' : 'off', rpm, ...spectrum })
    }
    if (ini) {
        details.push(file + ' ' + names.length + '/' + samples.length + ' SAMPLE, NATURAL, PEDALBLEND, MIX_VOLUME, PEDAL_MIX')
        if (names.some(name => /fa01/i.test(name))) details.push('Имена FA01, соответствие банку этой машины не подтверждено')
    }
    return {
        gain: header?.number('MIX_VOLUME', 1) ?? 1,
        driveGamma: pedal?.number('GAMMA', 1) ?? 1,
        coastGamma: pedal?.number('COAST_GAMMA', 1) ?? 1
    }
}

function peakWeight(row, order) {
    const hz = order * row.rpm / 60
    const rank = row.peaksHz.findIndex(f => Math.abs(f - hz) <= Math.max(4, .045 * hz))
    return rank < 0 ? 0 : 1 / (1 + .4 * rank)
}

function hasHalfOrders(rows, cylinders) {
    if (cylinders < 6 || cylinders % 2 || !rows.every(row => row.halfOrderPct)) return false
    const running = rows.filter(row => !row.idle)
    const dominant = running.filter(({ halfOrderPct: p }) => p[0] + p[2] >= 10)
    return dominant.length >= Math.max(2, running.length / 2)
}

function harmonics(rows, cylinders, halfOrders) {
    return Array.from({ length: 6 }, (_, i) => {
        if (!rows.length) return 1
        if (halfOrders && i < 3) {
            const power = mean(rows.map(row => row.halfOrderPct[2 * i + 1])) / 100
            return round(.4 + .9 * Math.sqrt(power))
        }
        const weights = rows.map(row => peakWeight(row, (i + 1) * cylinders / 2))
        return round(.78 + .62 * mean(weights))
    })
}

function engineOrders(row, cylinders, sideband) {
    const firing = peakWeight(row, cylinders / 2) ** 2
    const neighbor = sideband ** 2
    const second = cylinders === 2 ? 0 : peakWeight(row, cylinders) ** 2
    const norm = Math.hypot(firing, neighbor, second)
    if (!norm) return []
    return [round(firing / norm), round(neighbor / norm), round(second / norm)]
}

function curve(rows, mode, cylinders, halfOrders) {
    const samples = rows.filter(row => row.mode === mode).sort((a, b) => a.rpm - b.rpm)
    if (!samples.length) return []
    for (let i = 1; i < samples.length; i++) {
        if (samples[i].rpm === samples[i - 1].rpm) {
            throw new Error('Неоднозначные измерения ' + samples[i].source + '-' + mode + ' при ' + samples[i].rpm + ' об/мин')
        }
    }
    const reference = mean(rows.map(row => row.rmsDb))
    return samples.map(row => {
        const level = clamp(10 ** ((row.rmsDb - reference) / 40), .63, 1.45)
        const brightness = clamp(10 ** ((row.midDb - row.rmsDb + 9) / 40), .55, 1.55)
        const neighbor = peakWeight(row, (cylinders + 2) / 2)
        if (halfOrders) {
            const amplitude = pct => pct < 1 ? 0 : Math.sqrt(pct / 100)
            const half = amplitude(row.halfOrderPct[0])
            const thirdHalf = amplitude(row.halfOrderPct[2])
            return [row.rpm, round(level), round(brightness), round(.2 * neighbor), round(half), round(.6 * thirdHalf)]
        }
        const point = [row.rpm, round(level), round(brightness), round(.6 + .85 * neighbor)]
        if (row.source !== 'exhaust') point.push(...engineOrders(row, cylinders, neighbor))
        return point
    })
}

function readMotorMeasurements({ directory, bank, guids }, file, cylinders) {
    if (!file && bank && guids) {
        const { rows, bankHash } = analyzeSoundBank(directory, cylinders)
        return { hash: bankHash, name: 'measurements.csv', csv: measurementCsv(rows, bankHash, cylinders) }
    }

    const hash = bank && createHash('sha256').update(readFileSync(bank)).digest('hex')
    if (!file) return { hash }
    return { hash, name: basename(file), csv: readFileSync(file, 'utf8') }
}

function calibration(sources, measurements, cylinders) {
    if (!Number.isInteger(cylinders) || cylinders < 1 || cylinders > 16) throw new Error('Ожидается от 1 до 16 цилиндров')
    const details = []
    const { hash, name: csvName, csv } = readMotorMeasurements(sources, measurements, cylinders)
    if (hash) details.push('SHA-256 банка ' + hash)
    if (sources.events.length) details.push('Имена в GUIDs.txt без гарантии воспроизведения: ' + sources.events.join(', '))
    const rows = []
    const settings = {}
    for (const [source, name] of [['exterior', 'engine.ini'], ['cabin', 'engineINT.ini']]) {
        settings[source] = csv !== undefined
            ? { gain: 1, driveGamma: 1, coastGamma: 1 }
            : readSamples(sources, name, source, rows, details)
    }
    if (csv !== undefined) {
        rows.push(...readMeasurements(csv, hash, cylinders))
        details.push(csvName + ', строк ' + rows.length)
    }
    if (!rows.length) {
        throw new Error('Нет измерений двигателя. Проверьте банк и GUIDs.txt или INI и WAV в sfx, укажите --sfx либо --measurements.')
    }
    const halfOrders = hasHalfOrders(rows, cylinders)
    if (halfOrders) details.push('По долям мощности halfOrderPct добавлены 0,5 и 1,5 частоты вспышек')
    const select = source => rows.filter(row => row.source === source)
    const exhaustRows = select('exhaust')
    const exhaust = exhaustRows.some(row => row.mode === 'off' && !row.idle)
        ? exhaustRows : exhaustRows.filter(row => !row.idle)
    const shared = select('engine')
    function view(name) {
        const own = select(name)
        const selected = []
        if (!own.length) details.push(name + (shared.length ? ' по общим измерениям двигателя' : ' без отдельного спектра'))
        for (const mode of ['on', 'off']) {
            const source = own.some(row => row.mode === mode && !row.idle) ? own : shared
            const samples = source.filter(row => row.mode === mode && !row.idle)
            if (!samples.length) {
                details.push(name + ' ' + mode + ' по общей модели')
                continue
            }
            if (own.length && source === shared) details.push(name + ' ' + mode + ' по общим измерениям двигателя')
            selected.push(...samples)
            if (mode === 'off') {
                const idle = own.some(row => row.idle) ? own : source
                selected.push(...idle.filter(row => row.idle))
            }
        }
        return {
            ...settings[name],
            drive: curve(selected, 'on', cylinders, halfOrders),
            coast: curve(selected, 'off', cylinders, halfOrders)
        }
    }
    const tone = {
        cylinders,
        driveHarmonics: harmonics(rows.filter(row => row.mode === 'on'), cylinders, halfOrders),
        coastHarmonics: harmonics(rows.filter(row => row.mode === 'off' && !row.idle), cylinders, halfOrders),
        idleHarmonics: harmonics(rows.filter(row => row.idle), cylinders, halfOrders),
        exterior: view('exterior'),
        cabin: view('cabin'),
        exhaustDrive: curve(exhaust, 'on', cylinders, halfOrders),
        exhaustCoast: curve(exhaust, 'off', cylinders, halfOrders)
    }
    if (!exhaust.length) details.push('Выпуск по общей модели с уровнем двигателя')
    return { tone, details, count: rows.length, halfOrders }
}

function noiseSettings(section) {
    return section && {
        linear: section.number('SPEED_GAIN_0'),
        quadratic: section.number('SPEED_GAIN_1'),
        gain: section.number('VOLUME_GAIN'),
        pitchReference: section.number('PITCH_REFERENCE'),
        pitchGain: section.number('PITCH_GAIN')
    }
}

function backfireTone(sources, pattern, volume, name, details) {
    const clips = sources.names.filter(file => pattern.test(file))
        .map(file => measureWave(sources.get(file))).filter(Boolean)
    details.push(name + ': ' + clips.length + ' PCM16')
    if (!clips.length) return [110, 540, .06, volume]
    const tone = mean(clips.map(clip => clip.peaksHz.find(hz => hz >= 45 && hz <= 300) ?? 110))
    const ring = mean(clips.map(clip => clip.peaksHz.find(hz => hz > 300 && hz <= 4000) ?? 540))
    const decay = clamp(mean(clips.map(clip => clip.seconds)) / 7, .025, .11)
    return [round(tone), round(ring), round(decay), volume]
}

export function readSound(data, directory, engine, { sfx, measurements, cylinders }) {
    const ini = data.optional('sounds.ini')
    const position = ini?.optional('ENGINE')?.text('POSITION', '').toLowerCase()
    const skids = ini?.optional('SKIDS')
    const wind = ini?.optional('WIND')
    const rolling = ini?.optional('TYRE_ROLLING')
    const root = basename(directory).toLowerCase() === 'data' ? dirname(directory) : directory
    const source = sfx ? resolve(sfx) : join(root, 'sfx')
    if (sfx && !existsSync(source)) throw new Error('Нет указанного каталога sfx')
    const sources = readSources(source)
    const { tone, details, halfOrders } = calibration(sources, measurements, Number(cylinders ?? 4))
    const { idleRpm, revLimit } = engine
    const boost = engine.turbos.reduce((sum, turbo) =>
        sum + Math.min(turbo.maxBoost * turbo.adjustment, turbo.wastegate || turbo.maxBoost), 0)
    const peak = curve => curve.reduce((maximum, [, torque]) => Math.max(maximum, torque), 1)
    const driveTorque = peak(engine.torque) * (1 + boost)
    const coastTorque = peak(engine.coast)
    const knownPosition = ['front', 'mid', 'rear'].includes(position)
    const sound = {
        ...tone, idleRpm, revLimit, driveTorque, coastTorque,
        position: knownPosition ? position : 'front',
        skids: skids && {
            entry: skids.number('ENTRY_POINT'), gain: skids.number('MIX_VOLUME'),
            pitch: skids.number('PITCH_BASE'), pitchGain: skids.number('PITCH_GAIN')
        },
        wind: noiseSettings(wind),
        rolling: noiseSettings(rolling)
    }
    const provenance = {
        'sound.engine': { kind: 'derived', detail: 'MINIMUM, LIMITER, максимумы POWER_CURVE с пределом наддува и COAST_CURVE' },
        'sound.cylinders': cylinders === undefined
            ? { kind: 'estimate', detail: 'Приняты 4 цилиндра, равномерные вспышки за два оборота' }
            : { kind: 'source', detail: 'Число цилиндров задано при импорте' },
        'sound.position': knownPosition ? { kind: 'source', detail: 'sounds.ini ENGINE.POSITION' }
            : { kind: 'estimate', detail: 'Нет известного ENGINE.POSITION, двигатель спереди' },
        'sound.tone': { kind: 'derived', detail: details.join('. ') },
        'sound.engineOrders': { kind: 'estimate', detail: halfOrders
            ? 'Амплитуды 0,5 и 1,5 частоты вспышек по корню из доли мощности от 1 %, для 1,5 множитель 0,6. Соседний порядок до 0,2 по рангу пика. Первые три гармоники импульсов по средней мощности'
            : 'Веса частоты вспышек, соседнего порядка и второй гармоники вспышек по квадратам весов рангов пиков. При отсутствии совпадений сохраняется соседний порядок' },
        'sound.fallback': { kind: 'estimate', detail: 'Общий синтез и фильтры салона. Отдельных записей впуска, трансмиссии, шин, ветра и ударов нет в профиле. Турбина не синтезируется отдельно' }
    }
    const body = ini?.optional('BODY_WORK')
    if (body) {
        sound.body = { minimum: body.number('MIN'), gain: body.number('GAIN') }
        provenance['sound.body'] = { kind: 'estimate', detail: 'sounds.ini BODY_WORK, MIN как порог нормированного удара о стену' }
    }
    const backfire = ini?.optional('BACKFIRE')
    if (backfire) {
        const clips = []
        sound.backfire = {
            maxGas: backfire.number('MAXGAS'), triggerGas: backfire.number('TRIGGERGAS'),
            minRpm: backfire.number('MINRPM'), maxRpm: backfire.number('MAXRPM'),
            cabin: backfireTone(sources, /^backfire_\d+\.wav$/, backfire.number('VOLUME_IN'), 'backfire', clips),
            exterior: backfireTone(sources, /^backfireext_\d+\.wav$/, backfire.number('VOLUME_OUT'), 'backfireEXT', clips)
        }
        provenance['sound.backfire'] = { kind: 'source', detail: 'sounds.ini BACKFIRE, газ, обороты и уровни салона и внешнего вида' }
        provenance['sound.backfire.tone'] = { kind: 'estimate', detail: clips.join(', ') + '. Средние частоты пиков, при отсутствии 110 и 540 Гц. Оценка затухания по длительности' }
    }
    if (skids || rolling || wind) {
        const names = [skids && 'SKIDS', rolling && 'TYRE_ROLLING', wind && 'WIND'].filter(Boolean)
        provenance['sound.noise'] = { kind: 'source', detail: 'sounds.ini ' + names.join(', ') }
    }
    return { sound, provenance }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
    const { positionals, values } = parseArgs({
        options: { measurements: { type: 'string' }, cylinders: { type: 'string' } }, allowPositionals: true
    })
    if (positionals.length !== 1) throw new Error('node tools/vehicle/sound.mjs <sfx> [--measurements CSV] [--cylinders N]')
    const result = calibration(readSources(resolve(positionals[0])), values.measurements, Number(values.cylinders ?? 4))
    console.log(JSON.stringify(result, null, 2))
}
