import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { rotateBodyVector, validateVehicleProfile, vehicleFormat } from '../../src/vehicle/profile.ts'
import { BotPace } from '../../src/multiplayer/botPace.ts'
import { openData } from './data.mjs'
import { readSodiSetup } from './sodiSetup.mjs'
import { readChassis } from './chassis.mjs'
import { readDimensions } from './dimensions.mjs'
import { applyPowertrainMeasurement, readEngine, readTransmission } from './powertrain.mjs'
import { readWings } from './aero.mjs'
import { readSound } from './sound.mjs'

function readBrakeThermal(section) {
    return {
        torqueK: section.number('TORQUE_K'),
        coolTransfer: section.number('COOL_TRANSFER'),
        coolSpeedFactor: section.number('COOL_SPEED_FACTOR'),
        performance: section.curve('PERF_CURVE')
    }
}

function readBrakes(data) {
    const ini = data.ini('brakes.ini', { includeSections: ['DATA', 'TEMPS_FRONT', 'TEMPS_REAR'] })
    const brakes = ini.section('DATA')
    const electronics = data.optional('electronics.ini')
    const legacyAbs = electronics?.optional('ABS')
    const absV2 = electronics?.optional('ABS_V2')
    const tc = electronics?.optional('TRACTION_CONTROL')
    const provenance = {}
    let abs
    if (legacyAbs?.flag('PRESENT')) abs = legacyAbs
    if (absV2?.flag('PRESENT')) {
        if (abs) throw new Error('В electronics.ini одновременно установлены ABS и ABS_V2')
        if (absV2.number('CHANNELS') !== 4) throw new Error('Для ABS_V2 поддерживается только CHANNELS=4')
        abs = absV2
        provenance['brakes.abs'] = {
            kind: 'estimate',
            detail: 'electronics.ini ABS_V2, CHANNELS=4. Порог SLIP_RATIO_LIMIT и частота RATE_HZ применены к собственному регулятору каждого колеса. Алгоритм AC не воспроизведён'
        }
    }

    const profile = {
        torque: 2 * brakes.number('MAX_TORQUE'),
        frontShare: brakes.number('FRONT_SHARE'),
        handbrakePerWheel: brakes.number('HANDBRAKE_TORQUE')
    }
    if (ini.optional('TEMPS_FRONT') || ini.optional('TEMPS_REAR')) {
        profile.thermal = {
            front: readBrakeThermal(ini.section('TEMPS_FRONT')),
            rear: readBrakeThermal(ini.section('TEMPS_REAR'))
        }
        provenance['brakes.thermal'] = {
            kind: 'estimate',
            detail: 'brakes.ini TEMPS_FRONT и TEMPS_REAR. PERF_CURVE ограничивает рабочий момент. Нагрев от мощности торможения и охлаждение потоком оценочные. TRANSFER к шинам не применяется'
        }
    }
    if (abs) profile.abs = { slip: abs.number('SLIP_RATIO_LIMIT'), frequency: abs.number('RATE_HZ') }
    if (tc?.flag('PRESENT')) {
        profile.tc = {
            slip: tc.number('SLIP_RATIO_LIMIT'),
            frequency: tc.number('RATE_HZ'),
            minSpeed: tc.number('MIN_SPEED_KMH') / 3.6
        }
    }
    for (const [name, section] of [['abs', abs], ['tc', tc]]) {
        if (!profile[name] || !section.text('CURVE', '')) continue
        provenance['brakes.' + name + '.slip'] = {
            kind: 'estimate',
            detail: section.source + ' CURVE=' + section.text('CURVE') + ' не применяется. Для всех уровней принят SLIP_RATIO_LIMIT'
        }
    }
    return {
        brakes: profile,
        provenance,
        setup: { abs: !!profile.abs && abs.flag('ACTIVE'), tc: !!profile.tc && tc.flag('ACTIVE'), tcStrength: 1 }
    }
}

function toeOutDescription({ source, value, grid }) {
    if (!grid) return source + ' м без регулировки'
    const adjustment = 'сетка MIN/STEP/MAX ' + [grid.min, grid.step, grid.max].join('/')
        + ', расчётный индекс ' + grid.index + ', номинал ' + grid.nominal + ' м'
    const reason = grid.preserveSource
        ? ', неполная сетка, штатная позиция неоднозначна, принято исходное значение'
        : ''
    return source + ' → ' + value + ' м (' + adjustment + reason + ')'
}

function sourceVersion(ini) {
    return ini.optional('HEADER')?.text('VERSION', '') || 'не указана'
}

function describeFiles(files, car, tyres) {
    return [...files.keys()].sort().join(', ')
        + '. car.ini HEADER.VERSION=' + sourceVersion(car)
        + ', tyres.ini HEADER.VERSION=' + sourceVersion(tyres)
}

function provenance(files, { index, litres, axleHeights, toeOut, sourceCamber, recordedCamber, body, front, rear }, coastMode) {
    const type = axle => !axle.linkage ? 'AXLE' : 'strutCar' in axle.linkage ? 'STRUT' : 'DWB'
    const frontType = type(front), rearType = type(rear)
    const suspension = frontType === rearType ? frontType : frontType + ' спереди и ' + rearType + ' сзади'
    const millimeters = value => (1000 * value).toFixed(2)
    const axleHeight = ({ loadedRadius, travel, height }) =>
        [loadedRadius, travel, height].map(millimeters).join(' / ')
    const { origin, pitch, dryFrontShare } = body.pose
    const hubResidual = ({ hubHeight, height, loadedRadius }, axleZ) => {
        const [, y, z] = rotateBodyVector([0, hubHeight - origin[1], axleZ - origin[2]], -pitch)
        const modelZ = body.wheelbase * (.5 - dryFrontShare)
        return [y - (loadedRadius - height), z - (axleZ - modelZ)].map(millimeters).join(' / ')
    }
    const height = 'Нагруженный радиус при холодном давлении минус BASEY и ход ступицы от проектного нуля. '
        + 'По подрессоренной нагрузке, SPRING_RATE и ROD_LENGTH обычной пружины и HEAVE на колесо. '
        + (frontType === 'STRUT' || rearType === 'STRUT'
            ? 'Для STRUT при прямом руле сила пружины приведена по изменению длины стойки. '
                + 'При положительном сжатии к SPRING_RATE добавлено произведение PROGRESSIVE_SPRING_RATE на полное сжатие стойки в метрах. '
            : '')
        + 'При отсутствии ROD_LENGTH принято 0. Без прогрессии DWB и HEAVE и без упоров. '
        + 'Радиус / ход / высота в мм спереди ' + axleHeight(axleHeights.front) + ', сзади ' + axleHeight(axleHeights.rear)
    const steeringAxis = frontType === 'STRUT' ? 'STRUT_CAR' : 'WBTYRE_TOP'
    const arms = frontType === 'STRUT' || rearType === 'STRUT'
        ? 'Жёсткие рычаги и тяга, скользящая стойка STRUT. Знак перемещения рейки по плечу тяги'
        : 'Жёсткие рычаги и тяга DWB'

    const source = detail => ({ kind: 'source', detail })
    const derived = detail => ({ kind: 'derived', detail })
    const estimate = detail => ({ kind: 'estimate', detail })
    const rollingSlip = front.tire.compound.rollingFlexGain !== undefined || rear.tire.compound.rollingFlexGain !== undefined
        ? 'При наличии FLEX_GAIN в секции шины tyres.ini он записан в rollingFlexGain без пересчёта. '
            + 'По выбегу CSP вклад ROLLING_RESISTANCE_SLIP оценён через нормированное скольжение с развалом и нагрузкой. '
            + 'Граница 20 рад/с по модулю и насыщение единицей приближённые. Точное соответствие NdSlip, большие углы и задний ход не проверены. '
            + 'На оси без FLEX_GAIN остаётся оценка по углу увода.'
        : 'Вклад увода оценочный.'
    const camber = 'suspensions.ini STATIC_CAMBER спереди и сзади в градусах ' + sourceCamber.front + ' / ' + sourceCamber.rear
    return {
        files: source(files),
        'name,steering.lock': source('car.ini INFO, CONTROLS.STEER_LOCK от центра'),
        'body.wheelbase': source('suspensions.ini BASIC.WHEELBASE'),
        'body.mass,body.frontWeightShare': estimate('TOTALMASS включает водителя и четыре HUB_MASS. CG_LOCATION задаёт переднюю долю сухого подрессоренного кузова. Ступицы учтены на своих осях, ' + litres + ' л топлива по 0,745 кг/л в FUELTANK.POSITION от центра масс сухого кузова. Смещение ЦМ только по Y и Z, расход отключён'),
        'body.pose': estimate('Вращение вокруг X в рад по разности высот над осями, положительный угол поднимает нос. '
            + 'Высоты спереди и сзади в м ' + axleHeights.front.height + ' / ' + axleHeights.rear.height
            + '. Начало в ЦМ сухого кузова, Z сохраняет переднюю долю после поворота бака. '
            + 'Ступицы оставлены по девяти опорам. Отклонение Y / Z в осях кузова от BASEY + статический ход и положения оси в мм спереди '
            + hubResidual(axleHeights.front, -body.wheelbase / 2) + ', сзади ' + hubResidual(axleHeights.rear, body.wheelbase / 2)),
        'body.sprungInertia,body.sprungInertiaYZ': estimate('Параллелепипед INERTIA с массой TOTALMASS минус четыре HUB_MASS и точечная масса топлива в FUELTANK.POSITION от центра масс сухого кузова. Диагональ и компонент YZ тензора относительно ЦМ заправленного кузова в расчётных осях. Поперечная симметрия, без XY и XZ'),
        'body.length,body.width,body.height,body.frontOverhang': estimate('Габариты INERTIA с поправкой на крайние точки шин, равные свесы'),
        'body.massCenterHeight,body.mountHeight': estimate(height + '. Высоты взвешены по CG_LOCATION для центра масс сухого кузова. Крепление на 80 мм выше. Общий ЦМ учитывает топливо и высоты ступиц по пятну контакта с развалом'),
        'steering.centerAngle,steering.caster': derived('STEER_LOCK / |STEER_RATIO|, наклон оси WBTYRE_BOTTOM → ' + steeringAxis),
        'steering.torqueShare': estimate('Полный момент без усилителя'),
        'front,rear': source('suspensions.ini FRONT, REAR, ARB и HEAVE при наличии. Точки '
            + (rear.linkage ? suspension : frontType + ' спереди')
            + ' от ступицы, X внутрь, Y вверх, Z вперёд. Из X каждой точки вычитается RIM_OFFSET, при отсутствии принято 0'),
        'front.linkage.staticCamber,rear.linkage.staticCamber': recordedCamber
            ? derived(camber + '. Для штатного положения взяты CAMBER из alignment.csv с расширенной физикой CSP, initial = prepared = defaultValue, '
                + 'шкала 0,1° за единицу, спереди и сзади ' + recordedCamber.front + '° / ' + recordedCamber.rear + '°, перевод в рад')
            : source(camber + ', перевод в рад'),
        'front.linkage.toeOut,rear.linkage.toeOut': estimate('TOE_OUT вычитается из X внутреннего крепления при исходной длине тяги. '
            + 'Номинал от MIN в setup.ini в единицах 0,01 мм, ближайшая ступень, середина шага округляется вверх. '
            + 'Спереди ' + toeOutDescription(toeOut.front) + ', сзади ' + toeOutDescription(toeOut.rear)),
        'front.bump,rear.bump,front.droop,rear.droop': estimate('Ход до BUMPSTOP плюс 20 мм. Нулевая поправка плеча и развала поверх геометрии ' + suspension),
        'front.kinematics,rear.kinematics': estimate(arms + '. Направление движения рейки по плечу рулевой тяги, LINEAR_STEER_ROD_RATIO в м на градус среднего колеса. Таблица левой ступицы X вправо, Z назад, поворот и развал в рад по оси колеса с локальным статическим развалом до поворотов кулака'),
        'front.spring,rear.spring,front.heave,rear.heave': estimate(front.springForceDelta || rear.springForceDelta
            ? 'Для обычной пружины STRUT таблица springForceDelta даёт изменение силы на колесе в Н по ходу от покоя в м. '
                + 'Учтены полное сжатие, прогрессия и передаточное отношение при прямой рейке. Преднатяг добавляется один раз. '
                + 'DWB, HEAVE, упоры и DAMP рассчитываются по ходу и скорости колеса. Пороги DAMP_FAST в м/с, ARB в Н/м'
            : 'В динамике SPRING_RATE и DAMP заданы на колесе, прогрессия отсчитывается от положения покоя без статического сжатия и передаточного отношения стойки. Пороги DAMP_FAST приняты в м/с, ARB в Н/м'),
        'front.tire,rear.tire': source('tyres.ini, индекс ' + index + ', пары FRONT/REAR и THERMAL, давление psi → кПа, исходное холодное давление из PRESSURE_STATIC'),
        'tire.compound': estimate('По статической телеметрии RATE при PRESSURE_STATIC, поправка PRESSURE_SPRING_GAIN на каждый psi отклонения. По выбегу базовая и скоростная части качения в тысячных умножаются на 1 + PRESSURE_RR_GAIN × (PRESSURE_IDEAL / давление − 1). Скорость по свободному радиусу. ' + rollingSlip + ' Износ в км и процентах → доли, температура в °C'),
        'tire.halfPatchWidth,tire.halfPatchLength': estimate('75% ширины и 80% длины хорды при статической нагрузке и номинальной жёсткости'),
        'engine': source('engine.ini ENGINE_DATA, HEADER.POWER_CURVE и TURBO. Момент без дополнительных потерь'),
        'engine.coast': coastMode === 'FROM_COAST_REF'
            ? estimate('COAST_REF, NON_LINEARITY смешивает линейную и квадратичную зависимости момента от оборотов')
            : source('engine.ini HEADER.COAST_CURVE, модуль момента в Н·м'),
        'engine.ignitionRpm,engine.starterTorque,engine.resumeRpm': estimate('Половина холостых, разгон до холостых за 0,35 с без потерь, возврат на 97% отсечки'),
        'transmission,setup.differential': source('drivetrain.ini GEARS, TRACTION, AWD или DIFFERENTIAL, CLUTCH, GEARBOX в мс → с, AUTO_SHIFTER, AUTOCLUTCH и электронный AUTOBLIP'),
        'transmission.efficiency,transmission.inertia': estimate('КПД 1, при отсутствии инерции коробки 0,02 кг·м²'),
        'transmission.shiftClutch,transmission.engagementTime': estimate('При прямом переключении тяга размыкается сразу. UPSHIFT_PROFILE и DOWNSHIFT_PROFILE задают отпускание по POINT_1 и POINT_2 в мс. NONE и пропуск имени исключают дополнительное отпускание. Без секции AUTOCLUTCH принято 0,2 с'),
        'transmission.lockBasis,transmission.automatic': estimate('Блокировка как разность моментов валов. Без AUTOCLUTCH диапазон от холостого хода до удвоенных холостых, ниже возврата с отсечки. Порог по умолчанию 1,1, отсечение газа автоматом по умолчанию 0 с'),
        'brakes': source('brakes.ini DATA, для установленных ABS и TC пороги и активность из electronics.ini'),
        'brakes.torque,brakes.handbrakePerWheel': estimate('Суммарный момент 2 × MAX_TORQUE, ручной тормоз на каждое заднее колесо'),
        'wings,dragArea': estimate('aero.ini CHORD × SPAN, коэффициенты с усилениями, XYZ от ЦМ сухого кузова → −X,Y,−Z с поворотом по body.pose и переносом начала в общий ЦМ машины с топливом, скорость км/ч → м/с. Сопротивление только через крылья'),
        'wings.controllers,engine.turbos': estimate('Время фильтра из FILTER и LAG как постоянная экспоненты при 333 Гц')
    }
}

function finalDriveRatio(data, pair) {
    if (typeof pair !== 'string' || !/^[1-9]\d*\/[1-9]\d*$/.test(pair)) {
        throw new Error('Для --final-drive укажите числа зубьев ведомой и ведущей звёздочек, например 68/23')
    }
    const [driven, driver] = pair.split('/').map(Number)
    if (!Number.isSafeInteger(driven) || !Number.isSafeInteger(driver)) {
        throw new Error('Слишком большое число зубьев для --final-drive')
    }
    const setup = data.optional('setup.ini', { includeSections: ['FINAL_GEAR_RATIO'], separator: /^\/{2,}$/ })
    const file = setup?.optional('FINAL_GEAR_RATIO')?.text('RATIOS')
    if (file !== undefined) return { ratio: data.ratio(file, pair), source: file }
    return { ratio: driven / driver, source: 'отношение числа зубьев' }
}

export function importVehicle(dataDirectory, options = {}) {
    const { id, version, sfx, measurements, cylinders, bodyStyle, geometry } = options
    if (bodyStyle !== undefined && bodyStyle !== 'open-wheel') throw new Error('Ожидается --body-style open-wheel')
    const directory = resolve(dataDirectory)
    const carId = basename(basename(directory).toLowerCase() === 'data' ? dirname(directory) : directory)
    const alignment = options.alignment === undefined ? undefined : { directory: options.alignment, car: carId }
    const data = openData(directory)
    const preset = options.sodiSetup === undefined ? undefined : readSodiSetup(data, carId, options.sodiSetup)
    if (preset && [options.compound, options.fuel, options.finalDrive, alignment].some(value => value !== undefined)) {
        throw new Error('Для --sodi-setup не задавайте --compound, --fuel, --final-drive и --alignment')
    }
    const { compound, fuel } = preset ?? options
    const car = data.ini('car.ini', {
        includeSections: ['HEADER', 'INFO', 'BASIC', 'CONTROLS', 'FUEL', 'FUELTANK', 'RIDE']
    })
    const tyres = data.ini('tyres.ini')
    const dimensions = geometry ? readDimensions(data, directory) : undefined
    const chassis = readChassis(data, car, tyres, {
        compound, fuel, bodyStyle, measureBody: dimensions?.measureBody,
        alignment, axleTyreCurves: options.axleTyreCurves, wheels: preset?.wheels
    })
    const engineData = data.ini('engine.ini')
    const engine = readEngine(engineData)
    if (options.throttleMap) {
        engine.throttleMap = data.lut('throttle.lut').map(([pedal, fraction]) => [pedal / 100, fraction / 100])
    }
    const drive = readTransmission(data.ini('drivetrain.ini'), engine)
    const measured = options.powertrainMeasurement === undefined ? undefined : applyPowertrainMeasurement(
        engineData, engine, drive.transmission, JSON.parse(readFileSync(options.powertrainMeasurement, 'utf8')))
    const audio = readSound(data, directory, engine, { sfx, measurements, cylinders })
    const finalDrive = options.finalDrive === undefined ? preset?.finalDrive : finalDriveRatio(data, options.finalDrive)
    if (finalDrive) drive.transmission.finalDrive = finalDrive.ratio
    if (preset) drive.transmission.gearRatios[0] = preset.first.ratio
    if (options.reverseLikeFirst) {
        const { gearRatios, reverse } = drive.transmission
        drive.transmission.reverse = -gearRatios[0]
        drive.provenance['transmission.reverse'] = {
            kind: 'derived',
            detail: 'Задний ход по --reverse-like-first равен −GEAR_1 вместо GEARS.GEAR_R = ' + reverse
        }
    }
    const stopping = readBrakes(data)
    const wings = readWings(data.ini('aero.ini'), chassis.centerShift, chassis.body.pose.pitch, options.staticAero)
    const profile = {
        ...vehicleFormat,
        id: id ?? carId,
        name: options.name?.trim() || car.section('INFO').text('SCREEN_NAME'),
        sourceSetup: { compoundIndex: chassis.index, fuelLitres: chassis.litres },
        provenance: {
            ...provenance(describeFiles(data.files, car, tyres), chassis, engineData.section('HEADER').text('COAST_CURVE')),
            ...(finalDrive && {
                'transmission.finalDrive': {
                    kind: 'derived',
                    detail: 'Главная пара ' + (finalDrive.label ?? options.finalDrive) + ' вместо GEARS.FINAL, источник — ' + finalDrive.source
                        + (preset ? ', индекс ' + finalDrive.index + ' из ' + preset.name : '')
                }
            }),
            ...chassis.provenance,
            ...drive.provenance,
            ...measured,
            ...(engine.throttleMap && {
                'engine.throttleMap': {
                    kind: 'source',
                    detail: 'throttle.lut по --throttle-map. Положение педали и доля момента между накатом и полной тягой из процентов в доли'
                }
            }),
            ...stopping.provenance,
            ...audio.provenance
        },
        sound: audio.sound,
        body: chassis.body, steering: chassis.steering,
        front: chassis.front, rear: chassis.rear,
        engine, transmission: drive.transmission, brakes: stopping.brakes,
        wings, dragArea: 0,
        setup: { ...drive.setup, ...stopping.setup, pressure: chassis.front.tire.coldPressure }
    }
    if (preset) {
        profile.brakes.frontShare = preset.frontShare
        profile.setup.rearPressure = chassis.rear.tire.coldPressure
        profile.provenance['sourceSetup,brakes.frontShare,transmission.gearRatios'] = {
            kind: 'source',
            detail: preset.name + ' TYRES, FUEL, FRONT_BIAS в процентах, INTERNAL_GEAR_2 — индекс '
                + preset.first.index + ' в ' + preset.first.source
        }
        profile.provenance['front.tire,rear.tire'].detail = 'tyres.ini, индекс ' + compound
            + ', пары FRONT/REAR и THERMAL. Давление осей из ' + preset.name
            + ' в psi → кПа, RATE пересчитана от PRESSURE_STATIC по PRESSURE_SPRING_GAIN'
        profile.provenance['front.kinematics.camberOffset,rear.kinematics.camberOffset'] = {
            kind: 'derived',
            detail: preset.name + ' CAMBER в десятых долях градуса минус STATIC_CAMBER, слева и справа в радианах'
        }
    }
    if (options.name?.trim()) {
        profile.provenance['name,steering.lock'].detail = 'Название задано при импорте, car.ini CONTROLS.STEER_LOCK от центра'
    }
    if (options.staticAero) {
        profile.provenance['wings.controllers'] = {
            kind: 'estimate', detail: 'Взяты исходные ANGLE без DYNAMIC_CONTROLLER по --static-aero'
        }
    }
    if (dimensions) {
        profile.provenance['body.length,body.width,body.height,body.frontOverhang'] = {
            kind: 'estimate', detail: dimensions.detail
        }
    }
    if (profile.body.ridePoints) {
        profile.provenance['body.ridePoints'] = {
            kind: 'derived',
            detail: 'car.ini RIDE.PICKUP_FRONT_HEIGHT и PICKUP_REAR_HEIGHT на осях кузова, точки в расчётных координатах после применения body.pose'
        }
    }
    if (profile.body.floorColliders && !profile.provenance['body.floorColliders']) {
        profile.provenance['body.floorColliders'] = {
            kind: 'estimate',
            detail: 'colliders.ini CENTRE от ЦМ сухого подрессоренного кузова и размеры SIZE, в горизонтальной модели до применения body.pose, положение по CG_LOCATION и WHEELBASE'
        }
    }
    if (profile.body.shellPoints) {
        profile.provenance['body.shellPoints'] = {
            kind: 'estimate',
            detail: 'Точки контакта в горизонтальной модели по размерам и типу кузова до применения body.pose'
        }
    }
    if (bodyStyle) {
        profile.presentation = { kind: bodyStyle }
        profile.provenance.presentation = { kind: 'estimate', detail: 'Схематичный кузов по параметру --body-style' }
    }
    profile.revision = version ?? createHash('sha256').update(JSON.stringify(profile)).digest('hex').slice(0, 16)
    validateVehicleProfile(profile)
    return profile
}

function main() {
    const { positionals, values } = parseArgs({
        options: {
            id: { type: 'string' }, name: { type: 'string' }, version: { type: 'string' },
            compound: { type: 'string' }, fuel: { type: 'string' }, 'sodi-setup': { type: 'string' },
            sfx: { type: 'string' }, measurements: { type: 'string' }, cylinders: { type: 'string' },
            'throttle-map': { type: 'boolean' }, 'static-aero': { type: 'boolean' },
            'axle-tyre-curves': { type: 'boolean' },
            'powertrain-measurement': { type: 'string', multiple: true },
            'final-drive': { type: 'string', multiple: true }, 'reverse-like-first': { type: 'boolean' },
            'body-style': { type: 'string' }, geometry: { type: 'boolean' }, alignment: { type: 'string', multiple: true }
        },
        allowPositionals: true
    })
    const [input, output] = positionals
    if (positionals.length !== 2 || extname(output).toLowerCase() !== '.json') {
        throw new Error('node --experimental-strip-types tools/vehicle/import.mjs <data> <profile.json> [--id ID] [--name NAME] [--version VERSION] [--sodi-setup INI] [--compound INDEX] [--fuel LITRES] [--throttle-map] [--static-aero] [--axle-tyre-curves] [--powertrain-measurement JSON] [--final-drive TEETH/TEETH] [--reverse-like-first] [--sfx PATH] [--measurements CSV] [--cylinders N] [--body-style open-wheel] [--geometry] [--alignment SESSION]')
    }
    if (values.compound !== undefined && !/^\d+$/.test(values.compound)) throw new Error('Ожидается индекс состава шин')
    const compound = values.compound === undefined ? undefined : Number(values.compound)
    const fuel = values.fuel === undefined ? undefined : Number(values.fuel.trim() || NaN)
    if (values.alignment?.length > 1) throw new Error('Для --alignment укажите только одну сессию')
    const alignment = values.alignment?.[0]
    if (values['final-drive']?.length > 1) throw new Error('Укажите --final-drive один раз')
    const finalDrive = values['final-drive']?.[0]
    if (values['powertrain-measurement']?.length > 1) throw new Error('Укажите --powertrain-measurement один раз')
    const powertrainMeasurement = values['powertrain-measurement']?.[0]
    const profile = importVehicle(input, {
        ...values, compound, fuel, alignment, powertrainMeasurement, finalDrive, reverseLikeFirst: values['reverse-like-first'],
        throttleMap: values['throttle-map'], bodyStyle: values['body-style'], sodiSetup: values['sodi-setup'],
        staticAero: values['static-aero'], axleTyreCurves: values['axle-tyre-curves']
    })
    const pace = new BotPace(profile)
    const { acceleration } = pace.limitsAt(50 / 3.6, 0)
    const cornerSpeed = pace.cornerSpeed(1 / 50) * 3.6
    mkdirSync(dirname(output), { recursive: true })
    writeFileSync(output, JSON.stringify(profile, null, 2) + '\n')
    console.log(profile.name, profile.revision, '→', output)
    console.log('Тембр двигателя:', profile.provenance['sound.tone'].detail)
    console.log('AI, ускорение при 50 км/ч', acceleration.toFixed(2), 'м/с²,',
        'поворот радиусом 50 м', cornerSpeed.toFixed(1), 'км/ч')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
    try {
        main()
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
