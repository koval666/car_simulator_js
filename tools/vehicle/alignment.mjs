import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'csv-parse/sync'

function readRows(directory, name) {
    const rows = parse(readFileSync(join(directory, name)), {
        columns: true, group_columns_by_name: true, bom: true, skip_empty_lines: true
    })
    if (!rows.length) throw new Error('Нет данных в ' + name)
    return rows
}

function telemetryNumber(row, field) {
    const text = row[field]
    if (typeof text !== 'string' || !text.trim() || !Number.isFinite(Number(text))) {
        throw new Error('Для сверки кадров --alignment нужен числовой канал ' + field)
    }
    return Number(text)
}

function indexMovingFrames(rows, speed, load, rpm) {
    const fields = [speed, load + '_FL', load + '_FR', load + '_RL', load + '_RR']
    const frames = new Map()
    for (const row of rows) {
        const time = telemetryNumber(row, 'elapsed_s')
        const state = fields.map(field => Math.fround(telemetryNumber(row, field)))
        const engineSpeed = Math.fround(telemetryNumber(row, rpm))
        if (!state.every(Number.isFinite) || !Number.isFinite(engineSpeed)) {
            throw new Error('Показания телеметрии --alignment выходят за диапазон float32')
        }
        if (state[0] === 0) continue
        const key = state.join(',')
        frames.set(key, frames.has(key) ? null : { time, rpm: engineSpeed })
    }
    return frames
}

function requireCommonFrames(drive, forces) {
    const samples = indexMovingFrames(drive, 'SpeedKMH', 'Load', 'RPM')
    const frames = indexMovingFrames(forces, 'kmh', 'load', 'rpm')
    let offset
    let firstTime
    let separated = false
    for (const [key, frame] of frames) {
        const sample = samples.get(key)
        if (!sample || !frame) continue
        if (sample.rpm !== frame.rpm) throw new Error('Обороты в drive_*.csv и forces.csv расходятся')
        const delta = sample.time - frame.time
        offset ??= delta
        if (!Number.isFinite(delta) || Math.abs(delta - offset) > 1e-9) {
            throw new Error('Сдвиг времени между drive_*.csv и forces.csv непостоянен')
        }
        firstTime ??= frame.time
        if (frame.time > firstTime + 1e-9) separated = true
    }
    if (!separated) throw new Error('Для --alignment нужны два однозначных общих кадра движения в drive_*.csv и forces.csv')
}

function requireSession(directory, car) {
    const files = readdirSync(directory).filter(name => /^drive_.*\.csv$/i.test(name))
    if (files.length !== 1) throw new Error('Для --alignment нужен один drive_*.csv')
    const drive = readRows(directory, files[0])
    if (drive.some(row => row.car !== car)) {
        throw new Error('В drive_*.csv ожидался автомобиль ' + car)
    }
    const forces = readRows(directory, 'forces.csv')
    if (forces.some(row => row.extendedPhysics !== '1')) {
        throw new Error('Для --alignment нужна подтверждённая расширенная физика CSP')
    }
    requireCommonFrames(drive, forces)
}

function integer(row, field) {
    if (!/^-?\d+$/.test(row[field]) || !Number.isSafeInteger(Number(row[field]))) {
        throw new Error('Некорректное поле ' + field + ' для ' + row.name + ' в alignment.csv')
    }
    return Number(row[field])
}

function readSpinner(row) {
    const value = integer(row, 'value')
    const min = integer(row, 'min')
    const max = integer(row, 'max')
    const step = integer(row, 'step')
    const mode = integer(row, 'showClicksMode')
    const camber = row.name.startsWith('CAMBER_')
    if (value !== integer(row, 'listedValue') || value !== integer(row, 'defaultValue')
        || value < min || value > max || step <= 0 || (value - min) % step !== 0) {
        throw new Error('Не подтверждена штатная позиция ' + row.name + ' в alignment.csv')
    }
    if ((camber ? mode !== 0 : ![0, 2].includes(mode))
        || Math.fround(Number(row.displayMultiplier)) !== Math.fround(camber ? .1 : 1)) {
        throw new Error('Неподдерживаемые единицы ' + row.name + ' в alignment.csv')
    }
    return { value, min, max, step, mode }
}

function requireSameSpinner(a, b, name) {
    if (!a || !b || a.value !== b.value || a.min !== b.min || a.max !== b.max
        || a.step !== b.step || a.mode !== b.mode) {
        throw new Error('Несогласованные позиции или диапазоны ' + name + ' в alignment.csv')
    }
}

function requireCamberRange(section, spinner) {
    const step = section.number('STEP')
    if (section.number('SHOW_CLICKS') !== spinner.mode
        || section.number('MIN') * 10 !== spinner.min || section.number('MAX') * 10 !== spinner.max
        || ![.1, 1].includes(step) || spinner.step !== 1) {
        throw new Error('Шкала CAMBER в alignment.csv не соответствует ' + section.source)
    }
}

function requireToeRange(section, spinner, grid) {
    const { min, max, step, index } = grid
    const clicks = spinner.mode === 2
    if (section.number('SHOW_CLICKS') !== spinner.mode
        || spinner.min !== (clicks ? 0 : min)
        || spinner.max !== (clicks ? Math.floor((max - min) / step) : max)
        || spinner.step !== (clicks ? 1 : step)
        || spinner.value !== (clicks ? index : min + index * step)) {
        throw new Error('Шкала или позиция TOE_OUT в alignment.csv не соответствует ' + section.source)
    }
}

function requireSetup(initial, setup, toeOut) {
    if (!setup) throw new Error('Для --alignment нужны регуляторы в setup.ini')
    for (const [axle, toe] of [['F', toeOut.front], ['R', toeOut.rear]]) {
        for (const side of ['L', 'R']) {
            const camber = 'CAMBER_' + side + axle
            const name = 'TOE_OUT_' + side + axle
            requireCamberRange(setup.section(camber), initial.get(camber))
            if (initial.has(name) !== Boolean(toe.grid)) {
                throw new Error('Наличие ' + name + ' в alignment.csv не соответствует setup.ini')
            }
            if (toe.grid) requireToeRange(setup.section(name), initial.get(name), toe.grid)
        }
    }
}

export function readStockCamber({ directory, car }, setup, toeOut) {
    requireSession(directory, car)
    const initial = new Map()
    const prepared = new Map()
    for (const row of readRows(directory, 'alignment.csv')) {
        const { name, stage } = row
        if (row.car !== undefined && row.car !== car) throw new Error('В alignment.csv ожидался автомобиль ' + car)
        if (!/^(CAMBER|TOE_OUT)_[LR][FR]$/.test(name) || !['initial', 'prepared'].includes(stage)) {
            throw new Error('Для --alignment нужны только штатные снимки initial и prepared')
        }
        const snapshot = stage === 'initial' ? initial : prepared
        if (snapshot.has(name)) throw new Error('Повтор ' + name + ' в снимке ' + stage)
        snapshot.set(name, readSpinner(row))
    }
    for (const name of new Set([...initial.keys(), ...prepared.keys()])) {
        requireSameSpinner(initial.get(name), prepared.get(name), name)
    }
    for (const axle of ['F', 'R']) {
        requireSameSpinner(initial.get('CAMBER_L' + axle), initial.get('CAMBER_R' + axle), 'CAMBER')
        const left = initial.get('TOE_OUT_L' + axle)
        const right = initial.get('TOE_OUT_R' + axle)
        if (left || right) requireSameSpinner(left, right, 'TOE_OUT')
    }
    requireSetup(initial, setup, toeOut)
    return { front: initial.get('CAMBER_LF').value / 10, rear: initial.get('CAMBER_LR').value / 10 }
}
