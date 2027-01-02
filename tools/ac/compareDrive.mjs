import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'csv-parse/sync'
import { createServer } from 'vite'
import { detectShifts, directShifts, reportShifts } from './shifts.mjs'

const corners = ['FL', 'FR', 'RL', 'RR']

function readCsv(path) {
    return parse(readFileSync(path), {
        columns: true, group_columns_by_name: true, bom: true, skip_empty_lines: true
    })
}

function number(row, field) {
    if (typeof row[field] !== 'string' || !row[field].trim() || !Number.isFinite(Number(row[field]))) {
        throw new Error('Нет численного значения ' + field)
    }
    return Number(row[field])
}

function describePhysics(rows, path) {
    if (!rows) return 'Режим физики AC неизвестен'
    if (!rows.length) throw new Error('Нет данных в ' + path)

    const { physicsMode, extendedPhysics } = rows[0]
    if (physicsMode === undefined && extendedPhysics === undefined) return 'Режим физики AC неизвестен'
    if (!['extended', 'native'].includes(physicsMode) || !['0', '1'].includes(extendedPhysics)) {
        throw new Error('Нужны physicsMode (extended/native) и extendedPhysics (0/1) в ' + path)
    }
    if (rows.some(row => row.physicsMode !== physicsMode || row.extendedPhysics !== extendedPhysics)) {
        throw new Error('Запрошенный или фактический режим физики меняется в ' + path)
    }
    if (physicsMode === 'extended' && extendedPhysics !== '1') {
        throw new Error('Запрошенная расширенная физика CSP выключена в ' + path)
    }

    const state = extendedPhysics === '1' ? 'включена' : 'выключена'
    return `Расширенная физика CSP ${state} (запрос ${physicsMode})`
}

function validateStraight(rows, profile, path) {
    const fields = ['collisionCount', 'collisionDepth', 'collisionRejected',
        'steerCorrection', 'headingErrorDeg', 'lateralOffsetM']
    if (!rows || !fields.some(field => Object.hasOwn(rows[0], field))) return
    if (!Object.hasOwn(rows[0], 'physicsMode')) throw new Error('Нет маркеров физики в ' + path)

    const lockDeg = profile.steering?.lock
    const phases = ['hold', 'accelerate', 'coast', 'brake']
    let phase = 0
    let previous = -1
    let peak = 0
    for (const row of rows) {
        const time = number(row, 'elapsed_s')
        const nextPhase = phases.indexOf(row.phase)
        if (time <= previous || nextPhase < phase) {
            throw new Error('Проверьте время и фазу прямого заезда в ' + path)
        }
        previous = time
        phase = nextPhase
        if (row.collisionCount !== '0' || row.collisionRejected !== '0' || number(row, 'collisionDepth') > 0) {
            throw new Error(`Контакт или неверные маркеры столкновения на ${time} с в ${path}`)
        }
        number(row, 'headingErrorDeg')
        number(row, 'lateralOffsetM')
        if (!(lockDeg > 0) || number(row, 'steerLock') !== lockDeg) {
            throw new Error('Упор руля не совпадает с профилем в ' + path)
        }

        const accelerating = row.phase === 'accelerate'
        // CSP записывает отклик на предыдущую команду до передачи новой команды рулю.
        validateSteering(number(row, 'steer'), lockDeg, accelerating && peak < 95, time, path)
        peak = Math.max(peak, number(row, 'kmh'))
        const correction = Math.abs(number(row, 'steerCorrection'))
        if (correction > .025 || (correction && (!accelerating || peak >= 95))) {
            throw new Error(`Недопустимая коррекция руля на ${time} с в ${path}`)
        }
    }
    const last = rows.at(-1)
    if (peak < 95 || last.phase !== 'brake' || Math.abs(number(last, 'kmh')) > 1) {
        throw new Error('Неполная запись разгона и остановки в ' + path)
    }
    return lockDeg
}

function validateSteering(angle, lockDeg, allowed, time, path) {
    if (Math.abs(angle) > lockDeg * .025 || (angle && !allowed)) {
        throw new Error(`Недопустимый угол руля на ${time} с в ${path}`)
    }
}

function readShifts(forces, samples, profile, lockDeg) {
    if (lockDeg === undefined || forces[0].extendedPhysics !== '1') {
        throw new Error('--shifts требует forces.csv с контролем контактов и включённой расширенной физикой')
    }
    const acceleration = forces.filter(row => row.phase === 'accelerate').map(row => ({
        time: number(row, 'elapsed_s'),
        speed: number(row, 'kmh'),
        loads: corners.map(corner => number(row, 'load_' + corner)),
        gear: number(row, 'gear'),
        rpm: number(row, 'rpm'),
        gas: number(row, 'gas'),
        clutch: number(row, 'clutchState')
    }))
    return { ...detectShifts(acceleration, samples, profile), acceleration }
}

function launchCommands(samples, { acceleration, events }) {
    const commands = directShifts(samples, events, 'decision')
    const { decision } = events[0]
    const end = acceleration.findIndex(frame => frame.time === decision.time)
    // detectShifts проверяет непрерывное соответствие кадров CSP и Python на всём разгоне.
    const offset = decision.index - end
    let changed = 0
    for (let i = 0; i < end; i++) {
        const frame = acceleration[i]
        const index = offset + i
        const sample = samples[index]
        const { gear, clutch, throttle, brake } = sample.command
        if (gear !== 1 || frame.gear !== 1) continue
        if (frame.clutch < 0 || frame.clutch > 1 || clutch < 0 || clutch > 1) {
            throw new Error(`Сцепление вне диапазона 0–1 при трогании на ${frame.time} с`)
        }
        if (frame.clutch === 1 && clutch === 0) break
        if (throttle !== 1 || frame.gas !== 1 || brake !== 0) {
            throw new Error(`При трогании на ${frame.time} с нужен полный газ без торможения`)
        }
        const pedal = 1 - frame.clutch
        if (pedal === clutch) continue
        commands[index] = { ...sample, command: { ...sample.command, clutch: pedal } }
        changed++
    }
    return { commands, changed }
}

function readAssistMode(rows, field) {
    let mode
    for (const row of rows ?? []) {
        if (row[field] === undefined || row[field] === '') continue
        const value = number(row, field)
        if (mode !== undefined && mode !== value) {
            throw new Error(field + ' меняется в forces.csv. Сравнение требует постоянной настройки')
        }
        mode = value
    }
    return mode
}

function describeAssist(name, mode, available, enabled) {
    const source = mode === undefined ? 'режим CSP неизвестен, взята настройка профиля'
        : name.toLowerCase() + 'Mode=' + mode
    const mismatch = mode !== undefined && (mode > 0) !== enabled
    return name + ' — ' + source + ', в профиле ' + (available ? 'есть' : 'нет')
        + ', в модели ' + (enabled ? 'вкл.' : 'выкл.') + (mismatch ? ' Режимы не совпадают' : '')
}

function readSession(directory, profile, diagnose) {
    const names = readdirSync(directory).filter(name => /^drive_.*\.csv$/.test(name))
    if (names.length !== 1) throw new Error('Нужен один drive_*.csv в ' + directory)

    const path = join(directory, 'forces.csv')
    const forces = existsSync(path) ? readCsv(path) : undefined
    const physics = describePhysics(forces, path)
    const lockDeg = validateStraight(forces, profile, path)
    const contacts = lockDeg === undefined ? 'Контакты не проверены' : 'CSP не зарегистрировал контактов'

    const drive = join(directory, names[0])
    let previous = -1
    let peak = 0
    const samples = readCsv(drive).map(row => {
        const time = number(row, 'elapsed_s')
        if (time <= previous || row.car !== profile.id || row.track !== 'ks_drag' || row.layout !== 'drag2000') {
            throw new Error('Проверьте время, машину и конфигурацию прямой в ' + directory)
        }
        previous = time
        const speed = number(row, 'SpeedKMH')
        const brake = number(row, 'Brake')
        const throttle = number(row, 'Gas')
        let steering = 0
        if (lockDeg !== undefined) {
            const angle = number(row, 'Steer')
            validateSteering(angle, lockDeg, peak < 95 && throttle > .05 && brake < .05, time, drive)
            steering = -angle / lockDeg
        }
        peak = Math.max(peak, speed)
        return {
            time, speed,
            ...(diagnose && {
                delta: number(row, 'dt_s'),
                rpm: number(row, 'RPM'),
                loads: corners.map(corner => number(row, 'Load_' + corner))
            }),
            command: {
                gear: number(row, 'Gear') - 1, clutch: 1 - number(row, 'Clutch'),
                brake, throttle, handbrake: 0, steering
            }
        }
    })

    const last = forces?.at(-1)
    const setup = { ...profile.setup }
    if (profile.id === 'ad_sodi_rt10' || profile.id === 'ad_sodi_rt10_gx390') {
        setup.kart = { frontGrip: 1, rearGrip: 1 }
    }
    if (last?.compound && profile.sourceSetup) {
        if (number(last, 'compound') !== profile.sourceSetup.compoundIndex
            || Math.abs(number(last, 'fuel') - profile.sourceSetup.fuelLitres) > .01) {
            throw new Error('Состав шин или объём топлива не совпадает с импортом')
        }
    }
    const tcMode = readAssistMode(forces, 'tcMode')
    const absMode = readAssistMode(forces, 'absMode')
    if (tcMode !== undefined) setup.tc = tcMode > 0
    if (absMode !== undefined) setup.abs = absMode > 0
    if (last?.staticPsi_FL) {
        const psi = corners.map(corner => number(last, 'staticPsi_' + corner))
        if (setup.rearPressure !== undefined) {
            if (psi[0] !== psi[1] || psi[2] !== psi[3]) throw new Error('Давление слева и справа должно совпадать')
            setup.rearPressure = psi[2] * 6.894757293
        } else if (psi.some(value => value !== psi[0]) || profile.front.tire.coldPressure !== profile.rear.tire.coldPressure) {
            throw new Error('Для разных давлений по осям нужен отдельный профиль')
        }
        setup.pressure = psi[0] * 6.894757293
    }
    const shifts = diagnose ? readShifts(forces, samples, profile, lockDeg) : undefined
    return { samples, setup, tcMode, absMode, physics, contacts, shifts }
}

function crossing(rows, start, threshold, direction) {
    for (let i = 1; i < rows.length; i++) {
        const a = rows[i - 1], b = rows[i]
        if (b.time < start || (a.speed - threshold) * direction >= 0 || (b.speed - threshold) * direction < 0) continue
        const time = a.time + (threshold - a.speed) * (b.time - a.time) / (b.speed - a.speed)
        if (time >= start) return time
    }
}

function durations(rows, start, release, braking) {
    const result = {}
    let previous = start
    for (const [from, to] of [[0, 10], [10, 40], [40, 55], [55, 80], [80, 90], [90, 100]]) {
        const end = crossing(rows, previous, to, 1)
        if (end === undefined || end > release) return result
        result[from + '–' + to] = end - previous
        previous = end
    }
    result['0–100'] = previous - start
    const hundred = crossing(rows, release, 100, -1)
    if (hundred === undefined) return result
    const eighty = crossing(rows, hundred, 80, -1)
    if (eighty <= braking) {
        result['N 100–80'] = eighty - hundred
        const lastNeutral = rows.findLast(row => row.time < braking)
        const fiftyFive = crossing(rows, eighty, 55, -1)
        if (lastNeutral && fiftyFive <= lastNeutral.time) {
            result['N 80–55'] = fiftyFive - eighty
            result['N 100–55'] = fiftyFive - hundred
        }
    }
    if (hundred >= braking) {
        const stopped = crossing(rows, braking, .5, -1)
        if (stopped !== undefined) result['100–0,5'] = stopped - hundred
    }
    return result
}

function simulate(samples, setup, { Dynamics, dt }, end, coast, diagnose) {
    const car = new Dynamics(0, 0, undefined, undefined, undefined, setup)
    const simulated = []
    let index = 0
    for (let step = 0; step * dt < end; step++) {
        const time = step * dt
        while (index + 1 < samples.length && samples[index + 1].time <= time
            && (!coast || samples[index + 1].time < coast.braking)) index++
        if (time < samples[index].time) continue
        if (samples[index].command.gear < 0) {
            if (simulated.length) throw new Error('Задняя передача на прямой')
            continue
        }
        car.step(dt, samples[index].command)
        const sample = { time: time + dt, speed: car.linear.length() * 3.6 }
        if (diagnose) sample.rpm = car.drive.omega * 30 / Math.PI
        simulated.push(sample)
        if (coast && time >= coast.release && sample.speed < coast.target) break
    }
    return simulated
}

function compare(directory, profile, solver, normalizeSetup, diagnose, launchClutch) {
    const session = readSession(directory, profile, diagnose)
    const { samples, tcMode, absMode, physics, contacts, shifts } = session
    const setup = normalizeSetup(session.setup)
    const start = samples.find(row => row.command.throttle > .05)?.time
    const braking = samples.find(row => row.time > start && row.command.brake > .9)?.time
    if (braking === undefined) throw new Error('Нет разгона и последующего торможения')
    const neutral = samples.find(row => row.time > start && row.time < braking && row.speed >= 100
        && row.command.gear === 0 && row.command.throttle < .05)
    const release = neutral?.time ?? braking
    if (neutral && samples.some(({ time, command }) => time >= release && time < braking
        && (command.gear !== 0 || command.throttle >= .05 || command.brake >= .05))) {
        throw new Error('Прерван выбег на нейтрали')
    }
    const ac = durations(samples, start, release, braking)
    const coast = neutral && { braking, release, target: ac['N 100–55'] !== undefined ? 55 : 80 }
    const end = neutral ? braking + 30 : samples.at(-1).time
    const simulated = simulate(samples, setup, solver, end, coast, diagnose)
    const model = durations(simulated, start, release, neutral ? Infinity : braking)
    console.log(directory, profile.revision, profile.front.tire.compound?.name,
        [setup.pressure, setup.rearPressure].filter(value => value !== undefined).map(value => value.toFixed(1)).join(' / '), 'кПа')
    console.log(describeAssist('TC', tcMode, !!profile.brakes.tc, setup.tc && setup.tcStrength > 0))
    console.log(describeAssist('ABS', absMode, !!profile.brakes.abs, setup.abs))
    console.log(physics)
    console.log(contacts)
    console.table(Object.keys(ac).map(range => ({
        'км/ч': range, 'AC, с': ac[range].toFixed(3), 'Модель, с': model[range]?.toFixed(3) ?? '—'
    })))

    if (!shifts) return
    const variants = { AC: null, A: simulated }
    const times = { AC: ac, A: model }
    for (const [name, timing] of [['B', 'decision'], ['B+', 'response']]) {
        const commands = directShifts(samples, shifts.events, timing)
        variants[name] = simulate(commands, setup, solver, release, undefined, true)
        times[name] = durations(variants[name], start, release, Infinity)
    }
    if (launchClutch) {
        const { commands, changed } = launchCommands(samples, shifts)
        console.log(`C — вариант B со сцеплением 1 − clutchState CSP при трогании на I. Изменено кадров ${changed}.`)
        variants.C = simulate(commands, setup, solver, release, undefined, true)
        times.C = durations(variants.C, start, release, Infinity)
    }
    reportShifts(shifts, start, variants)
    console.table(Object.keys(ac).filter(range => !range.startsWith('N') && range !== '100–0,5').map(range => {
        const row = { 'км/ч': range }
        for (const [name, values] of Object.entries(times)) row[name + ', с'] = values[range]?.toFixed(3) ?? '—'
        return row
    }))
}

const args = process.argv.slice(2)
const diagnose = args[0] === '--shifts'
const launchClutch = diagnose && args[1] === '--launch-clutch'
const [json, ...directories] = args.slice(launchClutch ? 2 : diagnose ? 1 : 0)
if (!directories.length || json.startsWith('--') || directories.some(path => path.startsWith('--'))) {
    throw new Error('node tools/ac/compareDrive.mjs [--shifts [--launch-clutch]] <профиль.json> <папка заезда> ...')
}
const profile = JSON.parse(readFileSync(json, 'utf8'))
const vite = await createServer({
    configFile: false, envFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    define: { __VEHICLE_PROFILE__: JSON.stringify(profile) }
})
try {
    const { vehicleProfile } = await vite.ssrLoadModule('/src/vehicle/coupe.ts')
    if (vehicleProfile.revision !== profile.revision) throw new Error('Не удалось загрузить профиль')
    const { Dynamics } = await vite.ssrLoadModule('/src/physics/dynamics.ts')
    const { dt } = await vite.ssrLoadModule('/src/simulation/clock.ts')
    const { normalizeSetup } = await vite.ssrLoadModule('/src/vehicle/setup.ts')
    const solver = { Dynamics, dt }
    for (const directory of directories) compare(directory, profile, solver, normalizeSetup, diagnose, launchClutch)
} finally {
    await vite.close()
}
