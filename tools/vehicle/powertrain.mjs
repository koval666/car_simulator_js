function readCoast(ini, maxRpm) {
    const header = ini.section('HEADER')
    const mode = header.text('COAST_CURVE')
    if (mode === 'FROM_COAST_CURVE') return ini.section('COAST_CURVE').curve('FILENAME')
    if (mode !== 'FROM_COAST_REF') {
        if (/\.lut$/i.test(mode) || mode.startsWith('(')) return header.curve('COAST_CURVE')
        throw new Error('Неизвестный режим COAST_CURVE в engine.ini ' + mode)
    }

    const reference = ini.section('COAST_REF')
    const rpm = reference.number('RPM')
    const torque = reference.number('TORQUE')
    const nonlinearity = reference.number('NON_LINEARITY')
    if (rpm <= 0 || torque < 0 || nonlinearity < 0 || nonlinearity > 1) {
        throw new Error('Проверьте COAST_REF в engine.ini')
    }
    const speeds = [0, rpm]
    if (maxRpm > rpm) speeds.push(maxRpm)
    if (nonlinearity) {
        for (let i = 1; i < 64; i++) {
            const speed = maxRpm * (i / 64)
            if (speed !== rpm) speeds.push(speed)
        }
        speeds.sort((a, b) => a - b)
    }
    return speeds.map(speed => {
        const ratio = speed / rpm
        return [speed, torque * ratio * (1 + nonlinearity * (ratio - 1))]
    })
}

export function readEngine(ini) {
    const engine = ini.section('ENGINE_DATA')
    const torque = ini.section('HEADER').curve('POWER_CURVE')
    const idleRpm = engine.number('MINIMUM')
    const revLimit = engine.number('LIMITER')
    return {
        inertia: engine.number('INERTIA'),
        idleRpm,
        ignitionRpm: idleRpm * .5,
        starterTorque: engine.number('INERTIA') * idleRpm * Math.PI / 30 / .35,
        revLimit,
        resumeRpm: revLimit * .97,
        limiterHz: engine.number('LIMITER_HZ'),
        torque,
        coast: readCoast(ini, Math.max(revLimit, torque.at(-1)[0])),
        turbos: ini.numbered('TURBO').map(turbo => ({
            maxBoost: turbo.number('MAX_BOOST'),
            wastegate: turbo.number('WASTEGATE'),
            adjustment: turbo.flag('COCKPIT_ADJUSTABLE') ? engine.number('DEFAULT_TURBO_ADJUSTMENT') : 1,
            referenceRpm: turbo.number('REFERENCE_RPM'),
            gamma: turbo.number('GAMMA'),
            riseTime: turbo.filterTime('LAG_UP'),
            fallTime: turbo.filterTime('LAG_DN')
        }))
    }
}

function differential(section, prefix = '') {
    return {
        drive: section.number(prefix + 'POWER'),
        coast: section.number(prefix + 'COAST'),
        preload: section.number(prefix + 'PRELOAD')
    }
}

function readDrive(ini) {
    const type = ini.section('TRACTION').text('TYPE')
    if (type === 'AWD') {
        const awd = ini.section('AWD')
        return {
            frontShare: awd.number('FRONT_SHARE') / 100,
            frontDifferential: differential(awd, 'FRONT_DIFF_'),
            centerDifferential: differential(awd, 'CENTRE_DIFF_'),
            adjustable: differential(awd, 'REAR_DIFF_')
        }
    }

    const diff = differential(ini.section('DIFFERENTIAL'))
    if (type === 'RWD') return { frontShare: 0, adjustable: diff }
    if (type === 'FWD') return { frontShare: 1, adjustable: diff }
    throw new Error('Неизвестный тип привода ' + type)
}

function readClutchRelease(ini, autoClutch, key) {
    const name = autoClutch.text(key, 'NONE')
    if (name === 'NONE') return null

    const profile = ini.section(name)
    return { start: profile.number('POINT_1') / 1000, end: profile.number('POINT_2') / 1000 }
}

export function applyPowertrainMeasurement(ini, engine, transmission, measurement) {
    const { source, coast, clutch } = measurement
    const { automatic } = transmission
    const reference = ini.section('COAST_REF')
    if (ini.section('HEADER').text('COAST_CURVE') !== 'FROM_COAST_REF'
        || coast.idleRpm !== engine.idleRpm || coast.inertia !== engine.inertia
        || coast.referenceRpm !== reference.number('RPM') || coast.referenceTorque !== reference.number('TORQUE')
        || coast.nonlinearity !== reference.number('NON_LINEARITY')) {
        throw new Error('Измерение наката не соответствует ENGINE_DATA или COAST_REF')
    }
    if (clutch.capacity !== transmission.clutchCapacity || clutch.minRpm !== automatic.minClutchRpm
        || clutch.maxRpm !== automatic.maxClutchRpm) {
        throw new Error('Измерение сцепления не соответствует CLUTCH или AUTOCLUTCH')
    }

    const { maxRpm, linearNmPerRpm: linear, quadraticNmPerRpmSquared: quadratic } = coast
    if (![source, coast.runs, clutch.runs].every(value => typeof value === 'string' && value.trim())
        || !Number.isFinite(maxRpm) || maxRpm <= engine.idleRpm || maxRpm > engine.revLimit
        || ![linear, quadratic, clutch.halfTorqueSlipRadPerSecond, clutch.engagementExponent]
            .every(value => Number.isFinite(value) && value > 0)) {
        throw new Error('Проверьте источники, диапазон и коэффициенты измерений двигателя и сцепления')
    }

    const curve = engine.coast.filter(([rpm]) => rpm <= engine.ignitionRpm)
    for (let i = 0; i <= 64; i++) {
        const delta = (maxRpm - engine.idleRpm) * i / 64
        curve.push([engine.idleRpm + delta, delta * (linear + quadratic * delta)])
    }
    engine.coast = curve
    automatic.engagementExponent = clutch.engagementExponent
    transmission.clutchHalfTorqueSlip = clutch.halfTorqueSlipRadPerSecond
    return {
        'engine.coast': {
            kind: 'estimate',
            detail: source + ', ' + coast.runs + '. Свободный выбег от ' + engine.idleRpm + ' до ' + maxRpm
                + ' об/мин. Момент в Н·м по превышению холостых оборотов x равен ' + linear + ' x + '
                + quadratic + ' x². Выше сохранено крайнее значение. Ниже зажигания оставлены точки COAST_REF'
        },
        'transmission.automatic.engagementExponent,transmission.clutchHalfTorqueSlip': {
            kind: 'estimate',
            detail: source + ', ' + clutch.runs + '. Степень замыкания по clutchState в диапазоне AUTOCLUTCH. '
                + 'Разность угловых скоростей для половины доступного момента при частичном замыкании в рад/с'
        }
    }
}

export function readTransmission(ini, engine) {
    const { adjustable, ...drive } = readDrive(ini)
    const gears = ini.section('GEARS')
    const count = gears.number('COUNT')
    if (!Number.isSafeInteger(count) || count < 1 || count > gears.fields.size) {
        throw new Error('Проверьте число передач в drivetrain.ini')
    }
    const gearbox = ini.section('GEARBOX')
    const shifter = count === 1 ? ini.optional('AUTO_SHIFTER') : ini.section('AUTO_SHIFTER')
    const autoClutch = ini.optional('AUTOCLUTCH')
    const blip = ini.optional('AUTOBLIP')
    const shiftClutch = autoClutch && {
        up: readClutchRelease(ini, autoClutch, 'UPSHIFT_PROFILE'),
        down: readClutchRelease(ini, autoClutch, 'DOWNSHIFT_PROFILE')
    }
    const transmission = {
        ...drive,
        gearRatios: Array.from({ length: count }, (_, i) => gears.number('GEAR_' + (i + 1))),
        reverse: gears.number('GEAR_R'),
        finalDrive: gears.number('FINAL'),
        efficiency: 1,
        clutchCapacity: ini.section('CLUTCH').number('MAX_TORQUE'),
        inertia: gearbox.number('INERTIA', .02),
        upshiftDelay: gearbox.number('CHANGE_UP_TIME') / 1000,
        downshiftDelay: gearbox.number('CHANGE_DN_TIME') / 1000,
        ...(shiftClutch ? { shiftClutch } : { engagementTime: .2 }),
        cutoffTime: gearbox.number('AUTO_CUTOFF_TIME') / 1000,
        upshiftRpm: shifter?.number('UP') ?? engine.revLimit,
        downshiftRpm: shifter?.number('DOWN') ?? engine.idleRpm,
        automatic: {
            minClutchRpm: autoClutch?.number('MIN_RPM') ?? engine.idleRpm,
            maxClutchRpm: autoClutch?.number('MAX_RPM') ?? Math.min(engine.idleRpm * 2, engine.resumeRpm),
            slipThreshold: shifter?.number('SLIP_THRESHOLD', 1.1) ?? 1.1,
            cutoffTime: shifter?.number('GAS_CUTOFF_TIME', 0) ?? 0
        },
        blip: blip?.flag('ELECTRONIC') ? {
            rise: blip.number('POINT_0') / 1000,
            hold: blip.number('POINT_1') / 1000,
            end: blip.number('POINT_2') / 1000,
            level: blip.number('LEVEL')
        } : undefined,
        lockBasis: 'difference',
        torsenBiasRatio: 1
    }
    const setup = {
        differential: adjustable.drive || adjustable.coast || adjustable.preload ? 'lsd' : 'open',
        lsdDrive: adjustable.drive, lsdCoast: adjustable.coast, lsdPreload: adjustable.preload
    }
    const provenance = {}
    if (!shifter) {
        provenance['transmission.upshiftRpm,transmission.downshiftRpm'] = {
            kind: 'derived',
            detail: 'Одна передача вперёд без AUTO_SHIFTER. Неиспользуемые пороги переключения равны отсечке и холостым оборотам двигателя'
        }
    }
    return { transmission, setup, provenance }
}
