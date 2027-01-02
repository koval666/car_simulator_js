import type { VehicleSetup } from './setup'

export const kPaPerPsi = 6.894757293

export const vehicleFormat = {
    schema: 3,
    units: 'SI, rpm, kPa, Celsius, steering.lock, steering.centerAngle and wing angles in degrees',
    axes: 'right, up, back; ground at mid-wheelbase'
} as const

export type Point = readonly [number, number, number]
export type Curve = readonly (readonly [number, number])[]

export type Linkage = {
    lowerFront: Point
    lowerRear: Point
    lowerJoint: Point
    rack: Point
    tieRod: Point
    toeOut: number
    staticCamber: number
    rackTravelPerDegree: number
} & ({
    upperFront: Point
    upperRear: Point
    upperJoint: Point
} | {
    strutCar: Point
    strutTyre: Point
})

export type Kinematics = {
    travelSteps: number
    steeringSteps: number
    samples: number[]
    camberOffset?: readonly [left: number, right: number]
    maxResidual: number
    maxPositionError: number
    maxAngleError: number
}

export type SuspensionForces = {
    rate: number
    progressiveRate: number
    bumpDamping: number
    fastBumpDamping: number
    bumpThreshold: number
    reboundDamping: number
    fastReboundDamping: number
    reboundThreshold: number
    stopRate: number
    progressiveStopRate?: number
    stopBump: number
    stopDroop: number
}

export type TireProfile = {
    width: number
    radius: number
    inertia: number
    rate: number
    damping: number
    halfPatchWidth: number
    halfPatchLength: number
    rollingResistance: number
    coldPressure: number
    compound?: {
        name: string
        referenceLoad: number
        gripX: number
        gripY: number
        loadExponentX: number
        loadExponentY: number
        relaxationLength: number
        limitAngle: number
        speedSensitivity: number
        camberGain: number
        camberLinear: number
        camberQuadratic: number
        falloffLevel: number
        falloffSpeed: number
        idealPressure: number
        referencePressure: number
        pressureRate: number
        pressureGrip: number
        pressureRolling: number
        rollingSpeed: number
        rollingSlip: number
        rollingFlexGain?: number
        wear: Curve
        temperature: Curve
    }
}

export type AxleProfile = {
    track: number
    wheelMass: number
    bump: number
    droop: number
    antiRollRate: number
    leverageGain: number
    camberGain: number
    spring: SuspensionForces
    springForceDelta?: Curve
    heave?: SuspensionForces
    tire: TireProfile
    liveAxle?: boolean
    linkage?: Linkage
    kinematics?: Kinematics
}

export type DifferentialProfile = {
    drive: number
    coast: number
    preload: number
}

export type Wing = {
    name: string
    area: number
    position: Point
    angle: number
    drag: Curve
    lift: Curve
    heightDrag?: Curve
    heightLift?: Curve
    yawLiftGain: number
    controllers: {
        input: 'brake' | 'speed' | 'throttle'
        operation: 'add' | 'multiply'
        curve: Curve
        filterTime: number
        minAngle: number
        maxAngle: number
    }[]
}

type TonePoint = readonly [rpm: number, gain: number, brightness: number, sideband: number]
export type ToneCurve = readonly (TonePoint
    | readonly [...TonePoint, half: number, thirdHalf: number]
    | readonly [...TonePoint, firing: number, neighbor: number, second: number])[]

export type SoundView = {
    gain: number
    driveGamma: number
    coastGamma: number
    drive: ToneCurve
    coast: ToneCurve
}

export type SpeedNoise = {
    linear: number
    quadratic: number
    gain: number
    pitchReference: number
    pitchGain: number
}

type Burst = readonly [tone: number, ring: number, decay: number, gain: number]

export type SoundProfile = {
    idleRpm: number
    revLimit: number
    driveTorque: number
    coastTorque: number
    cylinders: number
    position: 'front' | 'mid' | 'rear'
    driveHarmonics: readonly number[]
    coastHarmonics: readonly number[]
    idleHarmonics: readonly number[]
    exterior: SoundView
    cabin: SoundView
    exhaustDrive: ToneCurve
    exhaustCoast: ToneCurve
    skids?: { entry: number, gain: number, pitch: number, pitchGain: number }
    wind?: SpeedNoise
    rolling?: SpeedNoise
    body?: { minimum: number, gain: number }
    backfire?: {
        maxGas: number
        triggerGas: number
        minRpm: number
        maxRpm: number
        cabin: Burst
        exterior: Burst
    }
}

type ClutchRelease = { start: number, end: number } | null

export type BrakeThermal = {
    torqueK: number
    coolTransfer: number
    coolSpeedFactor: number
    performance: Curve
}

export type VehicleProfile = typeof vehicleFormat & {
    id: string
    revision: string
    name: string
    sourceSetup?: { compoundIndex: number, fuelLitres: number }
    presentation?: { kind: 'open-wheel' }
    sound: SoundProfile
    provenance: Record<string, { kind: 'source' | 'derived' | 'estimate', detail: string }>
    body: {
        length: number
        width: number
        height: number
        wheelbase: number
        frontOverhang: number
        mass: number
        frontWeightShare: number
        massCenterHeight: number
        sprungInertia: Point
        sprungInertiaYZ?: number
        pose?: { origin: Point, pitch: number, dryFrontShare: number }
        ridePoints?: { front: Point, rear: Point }
        mountHeight: number
        floorColliders?: { center: Point, size: Point }[]
        shellPoints?: Point[]
    }
    steering: {
        lock: number
        centerAngle: number
        caster: number
        torqueShare: number
    }
    front: AxleProfile
    rear: AxleProfile
    engine: {
        inertia: number
        idleRpm: number
        ignitionRpm: number
        starterTorque: number
        revLimit: number
        resumeRpm: number
        limiterHz: number
        torque: Curve
        coast?: Curve
        throttleMap?: Curve
        turbos: {
            maxBoost: number
            wastegate: number
            adjustment: number
            referenceRpm: number
            gamma: number
            riseTime: number
            fallTime: number
        }[]
    }
    transmission: {
        gearRatios: number[]
        reverse: number
        finalDrive: number
        efficiency: number
        clutchCapacity: number
        clutchHalfTorqueSlip?: number
        inertia: number
        upshiftDelay: number
        downshiftDelay: number
        cutoffTime: number
        upshiftRpm: number
        downshiftRpm: number
        automatic?: {
            minClutchRpm: number
            maxClutchRpm: number
            engagementExponent?: number
            slipThreshold: number
            cutoffTime: number
        }
        blip?: { rise: number, hold: number, end: number, level: number }
        lockBasis: 'transfer' | 'difference'
        torsenBiasRatio: number
        frontShare: number
        frontDifferential?: DifferentialProfile
        centerDifferential?: DifferentialProfile
    } & ({
        shiftClutch: { up: ClutchRelease, down: ClutchRelease }
    } | {
        engagementTime: number
        downshiftRelease?: number
    })
    brakes: {
        torque: number
        frontShare: number
        handbrakePerWheel: number
        thermal?: { front: BrakeThermal, rear: BrakeThermal }
        abs?: { slip: number, frequency: number }
        tc?: { slip: number, frequency: number, minSpeed: number }
    }
    dragArea: number
    wings: Wing[]
    setup: VehicleSetup
}

export function rotateBodyVector([x, y, z]: Point, pitch: number): Point {
    const cos = Math.cos(pitch), sin = Math.sin(pitch)
    return [x, y * cos - z * sin, y * sin + z * cos]
}

export function bodyModelOffset(body: VehicleProfile['body']): Point {
    if (!body.pose) return [0, 0, 0]
    const { origin, dryFrontShare, pitch } = body.pose
    const modelZ = body.wheelbase * (.5 - dryFrontShare)
    const [, y, z] = rotateBodyVector([0, origin[1], modelZ], pitch)
    return [origin[0], origin[1] - y, origin[2] - z]
}

function requireValue(valid: boolean, field: string) {
    if (!valid) throw new Error(`Некорректный профиль автомобиля, проверьте ${field}`)
}

function numbers<T extends object>(data: T, fields: (keyof T)[], minimum = -Infinity) {
    for (const field of fields) {
        const value = data?.[field]
        requireValue(typeof value === 'number' && Number.isFinite(value) && value >= minimum, String(field))
    }
}

function point(value: Point) {
    requireValue(Array.isArray(value) && value.length === 3 && value.every(Number.isFinite), 'координаты')
}

function curve(values: Curve) {
    requireValue(Array.isArray(values) && values.length >= 2, 'таблицу')
    let previous = -Infinity
    for (const pair of values) {
        requireValue(Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite) && pair[0] > previous,
            'значения и порядок аргументов таблицы')
        previous = pair[0]
    }
}

export function verticalRate(tire: TireProfile, pressure: number) {
    if (!(pressure > 0)) throw new Error('Давление в шине должно быть положительным')
    const model = tire.compound
    if (!model) return tire.rate
    const rate = tire.rate + model.pressureRate * (pressure - tire.coldPressure)
    if (!(rate > 0)) throw new Error('При выбранном давлении вертикальная жёсткость шины неположительна')
    return rate
}

function validateAxle(axle: AxleProfile) {
    numbers(axle, ['track', 'wheelMass', 'bump', 'droop'], Number.EPSILON)
    numbers(axle, ['antiRollRate'], 0)
    numbers(axle, ['leverageGain', 'camberGain'])
    const { tire, linkage, kinematics, spring, springForceDelta, heave } = axle
    requireValue(axle.liveAxle === undefined || (typeof axle.liveAxle === 'boolean'
        && (!axle.liveAxle || (!linkage && axle.camberGain === 0))), 'кинематику неразрезного моста')
    requireValue(!!linkage === !!kinematics, 'геометрию и таблицу кинематики')
    if (kinematics) {
        const { travelSteps, steeringSteps, samples, camberOffset } = kinematics
        if (camberOffset !== undefined) {
            requireValue(Array.isArray(camberOffset) && camberOffset.length === 2
                && camberOffset.every(angle => Number.isFinite(angle) && Math.abs(angle) < Math.PI / 2),
                'поправки развала колёс')
        }
        requireValue(Number.isInteger(travelSteps) && travelSteps > 0 && travelSteps % 2 === 0
            && Number.isInteger(steeringSteps) && steeringSteps >= 0 && steeringSteps % 2 === 0
            && (steeringSteps > 0) === !!linkage?.rackTravelPerDegree
            && Array.isArray(samples) && samples.length === (travelSteps + 1) * (steeringSteps + 1) * 4
            && samples.every(Number.isFinite), 'сетку кинематики')
        numbers(kinematics, ['maxResidual', 'maxPositionError', 'maxAngleError'], 0)
    }
    for (const force of heave ? [spring, heave] : [spring]) {
        numbers(force, ['rate', 'bumpDamping', 'fastBumpDamping', 'bumpThreshold',
            'reboundDamping', 'fastReboundDamping', 'reboundThreshold', 'stopRate', 'stopBump', 'stopDroop'], 0)
        numbers(force, ['progressiveRate'])
        if (force.progressiveStopRate !== undefined) numbers(force, ['progressiveStopRate'], 0)
    }
    requireValue(spring.rate > 0 || (heave?.rate ?? 0) > 0, 'жёсткость подвески')
    if (springForceDelta !== undefined) {
        curve(springForceDelta)
        requireValue(spring.rate > 0 && axle.leverageGain === 0, 'приведённую силу пружины')
        requireValue(springForceDelta[0][0] <= -axle.droop
            && springForceDelta[springForceDelta.length - 1][0] >= axle.bump, 'диапазон хода пружины')
        requireValue(springForceDelta.some(([travel, force]) => travel === 0 && force === 0)
            && springForceDelta.every(([travel, force]) => Math.sign(travel) === Math.sign(force)),
            'ноль и направление изменения силы пружины')
    }
    if (linkage) {
        if ('strutCar' in linkage) {
            point(linkage.strutCar)
            point(linkage.strutTyre)
            requireValue(linkage.strutCar[1] > linkage.strutTyre[1], 'высоту стойки STRUT')
        } else {
            point(linkage.upperFront)
            point(linkage.upperRear)
            point(linkage.upperJoint)
        }
        for (const p of [linkage.lowerFront, linkage.lowerRear, linkage.lowerJoint, linkage.rack, linkage.tieRod]) point(p)
        numbers(linkage, ['toeOut', 'staticCamber', 'rackTravelPerDegree'])
    }

    numbers(tire, ['radius', 'width', 'halfPatchLength', 'halfPatchWidth', 'inertia', 'coldPressure', 'rate'], Number.EPSILON)
    numbers(tire, ['damping', 'rollingResistance'], 0)
    requireValue(tire.halfPatchLength < tire.radius && 2 * tire.halfPatchWidth <= tire.width, 'размер пятна')
    const model = tire.compound
    if (!model) return
    numbers(model, ['referenceLoad', 'referencePressure', 'idealPressure', 'gripX', 'gripY',
        'relaxationLength', 'limitAngle', 'loadExponentX', 'loadExponentY'], Number.EPSILON)
    numbers(model, ['speedSensitivity', 'camberGain', 'camberLinear', 'camberQuadratic', 'falloffLevel',
        'falloffSpeed', 'pressureRate', 'pressureGrip', 'pressureRolling', 'rollingSpeed', 'rollingSlip'])
    if (model.rollingFlexGain !== undefined) numbers(model, ['rollingFlexGain'], 0)
    curve(model.wear)
    curve(model.temperature)
    requireValue(model.limitAngle < Math.PI / 2 && model.falloffLevel >= 0 && model.falloffLevel <= 1
        && model.falloffSpeed >= 0 && model.speedSensitivity >= 0 && model.pressureRate >= 0 && model.wear.at(-1)![0] > 0
        && model.temperature.every(pair => pair[1] >= 0) && model.wear.every(pair => pair[1] >= 0), 'параметры состава')
    verticalRate(tire, tire.coldPressure)
}

function validateSound(sound: SoundProfile, engine: VehicleProfile['engine']) {
    requireValue(sound?.idleRpm === engine.idleRpm && sound.revLimit === engine.revLimit, 'обороты для звука')
    numbers(sound, ['driveTorque', 'coastTorque'], Number.EPSILON)
    requireValue(Number.isInteger(sound.cylinders) && sound.cylinders >= 1 && sound.cylinders <= 16
        && ['front', 'mid', 'rear'].includes(sound.position), 'число цилиндров и положение двигателя')
    for (const gains of [sound.driveHarmonics, sound.coastHarmonics, sound.idleHarmonics]) {
        requireValue(Array.isArray(gains) && gains.length === 6
            && gains.every(x => Number.isFinite(x) && x >= 0 && x <= 2), 'гармоники двигателя')
    }
    for (const view of [sound.exterior, sound.cabin]) {
        numbers(view, ['gain'], 0)
        numbers(view, ['driveGamma', 'coastGamma'], Number.EPSILON)
        requireValue(view.gain <= 4 && view.driveGamma <= 16 && view.coastGamma <= 16, 'микшер двигателя')
    }
    for (const points of [sound.exterior.drive, sound.exterior.coast, sound.cabin.drive, sound.cabin.coast,
        sound.exhaustDrive, sound.exhaustCoast]) {
        requireValue(Array.isArray(points), 'кривую тембра')
        let previous = 0
        for (const row of points) {
            requireValue(Array.isArray(row) && (row.length === 4 || row.length === 6 || row.length === 7) && row.every(Number.isFinite)
                && row[0] > previous && row.slice(1).every(x => x >= 0 && x <= 2), 'точку спектра двигателя')
            if (row.length === 6) {
                requireValue(sound.cylinders >= 6 && sound.cylinders % 2 === 0
                    && Math.hypot(row[4], row[5]) <= 1.001, 'половинные порядки частоты вспышек')
            }
            if (row.length === 7) {
                requireValue(points !== sound.exhaustDrive && points !== sound.exhaustCoast
                    && (sound.cylinders !== 2 || row[6] === 0)
                    && Math.abs(Math.hypot(row[4], row[5], row[6]) - 1) <= .001, 'веса порядков двигателя')
            }
            previous = row[0]
        }
    }
    if (sound.skids) {
        numbers(sound.skids, ['gain', 'entry', 'pitch', 'pitchGain'], 0)
        requireValue(sound.skids.gain <= 4 && sound.skids.entry <= 1 && sound.skids.pitch <= 4
            && sound.skids.pitchGain <= 4, 'звук скольжения')
    }
    if (sound.body) {
        numbers(sound.body, ['minimum', 'gain'], 0)
        requireValue(sound.body.minimum <= 1 && sound.body.gain <= 4, 'звук удара кузова')
    }
    const burst = sound.backfire
    if (burst) {
        numbers(burst, ['maxGas', 'triggerGas', 'minRpm', 'maxRpm'], 0)
        requireValue(burst.maxGas < burst.triggerGas && burst.triggerGas <= 1
            && burst.minRpm < burst.maxRpm, 'пороги прострела')
        for (const tone of [burst.cabin, burst.exterior]) {
            requireValue(Array.isArray(tone) && tone.length === 4 && tone.every(Number.isFinite)
                && tone[0] > 0 && tone[0] <= 300 && tone[1] > 0 && tone[1] <= 4000
                && tone[2] > 0 && tone[2] <= 1 && tone[3] >= 0 && tone[3] <= 4, 'тембр прострела')
        }
    }
    for (const noise of [sound.wind, sound.rolling]) {
        if (!noise) continue
        numbers(noise, ['linear', 'quadratic', 'gain', 'pitchGain'], 0)
        numbers(noise, ['pitchReference'], Number.EPSILON)
        requireValue(noise.gain <= 4 && noise.pitchGain <= 4, 'шум движения')
    }
}

function validateBodyPose(body: VehicleProfile['body']) {
    if (body.sprungInertiaYZ !== undefined) {
        numbers(body, ['sprungInertiaYZ'])
        const [, yy, zz] = body.sprungInertia
        requireValue(body.sprungInertiaYZ ** 2 < yy * zz, 'тензор инерции кузова')
    }
    if (body.pose !== undefined) {
        numbers(body.pose, ['pitch', 'dryFrontShare'])
        const { origin, pitch, dryFrontShare } = body.pose
        point(origin)
        requireValue(origin[0] === 0 && origin[1] > 0 && Math.abs(pitch) < Math.PI / 2
            && dryFrontShare > 0 && dryFrontShare < 1, 'исходную позу кузова')
    }
    if (body.ridePoints !== undefined) {
        point(body.ridePoints?.front)
        point(body.ridePoints?.rear)
    }
}

export function validateVehicleProfile(value: unknown): asserts value is VehicleProfile {
    const profile = value as VehicleProfile
    if (profile?.schema !== vehicleFormat.schema) {
        throw new Error('Неизвестная или устаревшая версия профиля автомобиля. Повторите импорт INI и LUT.')
    }
    requireValue(profile.units === vehicleFormat.units
        && profile.axes === vehicleFormat.axes, 'формат, единицы и оси')
    for (const label of [profile.id, profile.revision, profile.name]) {
        requireValue(typeof label === 'string' && !!label.trim(), 'название, идентификатор и версию')
    }
    requireValue(profile.presentation === undefined || profile.presentation?.kind === 'open-wheel', 'тип кузова')
    if (profile.sourceSetup !== undefined) {
        numbers(profile.sourceSetup, ['compoundIndex', 'fuelLitres'], 0)
        requireValue(Number.isSafeInteger(profile.sourceSetup.compoundIndex), 'индекс состава шин')
    }
    if (profile.presentation?.kind === 'open-wheel') {
        requireValue(!!profile.body?.floorColliders?.length, 'для открытых колёс нужны опоры днища из colliders.ini')
        requireValue(!!profile.body.shellPoints?.length, 'для открытых колёс нужны точки контакта кузова')
        requireValue([profile.front, profile.rear].every(axle => axle?.linkage && !('strutCar' in axle.linkage)),
            'для открытых колёс нужны рычаги DWB обеих осей')
    }
    requireValue(!!profile.provenance && Object.keys(profile.provenance).length > 0, 'источники')
    for (const record of Object.values(profile.provenance)) {
        requireValue(['source', 'derived', 'estimate'].includes(record.kind)
            && typeof record.detail === 'string' && !!record.detail.trim(), 'происхождение значения')
    }
    const { body, steering, engine, transmission, brakes, setup } = profile
    numbers(body, ['length', 'width', 'height', 'wheelbase', 'mass', 'massCenterHeight', 'mountHeight'], Number.EPSILON)
    numbers(body, ['frontOverhang', 'frontWeightShare'], 0)
    requireValue(body.frontOverhang + body.wheelbase <= body.length && body.massCenterHeight < body.height, 'геометрию')
    point(body.sprungInertia)
    requireValue(body.sprungInertia.every(x => x > 0), 'инерцию кузова')
    validateBodyPose(body)
    const pitch = body.pose?.pitch ?? 0
    const offsetY = bodyModelOffset(body)[1]
    const modelHeight = (y: number, z: number) => offsetY + y * Math.cos(pitch) - z * Math.sin(pitch)
    if (body.floorColliders !== undefined) {
        requireValue(Array.isArray(body.floorColliders) && body.floorColliders.length > 0, 'опоры днища')
        for (const box of body.floorColliders) {
            point(box?.center)
            point(box?.size)
            const bottom = box.center[1] - box.size[1] / 2
            const end = box.center[2] + Math.sign(pitch) * box.size[2] / 2
            requireValue(box.size.every(x => x > 0) && modelHeight(bottom, end) > 0, 'размеры и просвет днища')
        }
    }
    if (body.shellPoints !== undefined) {
        requireValue(Array.isArray(body.shellPoints) && body.shellPoints.length > 0, 'точки оболочки кузова')
        for (const position of body.shellPoints) {
            point(position)
            requireValue(modelHeight(position[1], position[2]) > 0, 'высоту точек оболочки кузова')
        }
    }
    validateAxle(profile.front)
    validateAxle(profile.rear)
    requireValue(body.mass * body.frontWeightShare > 2 * profile.front.wheelMass
        && body.mass * (1 - body.frontWeightShare) > 2 * profile.rear.wheelMass, 'распределение масс')
    numbers(steering, ['lock', 'centerAngle'], Number.EPSILON)
    numbers(steering, ['caster', 'torqueShare'])
    requireValue(steering.centerAngle < 90, 'угол поворота')

    numbers(engine, ['inertia', 'ignitionRpm', 'idleRpm', 'revLimit', 'resumeRpm', 'starterTorque'], Number.EPSILON)
    numbers(engine, ['limiterHz'], 0)
    requireValue(engine.ignitionRpm < engine.idleRpm && engine.idleRpm < engine.resumeRpm
        && engine.resumeRpm < engine.revLimit, 'диапазон оборотов')
    curve(engine.torque)
    validateSound(profile.sound, engine)
    if (engine.coast) curve(engine.coast)
    if (engine.throttleMap !== undefined) {
        const map = engine.throttleMap
        curve(map)
        const last = map[map.length - 1]
        requireValue(map[0][0] === 0 && map[0][1] === 0 && last[0] === 1 && last[1] === 1
            && map.every((point, i) => i === 0 || point[1] >= map[i - 1][1]), 'характеристику педали газа')
    }
    for (const turbo of engine.turbos) {
        numbers(turbo, ['referenceRpm', 'gamma'], Number.EPSILON)
        numbers(turbo, ['maxBoost', 'wastegate', 'adjustment', 'riseTime', 'fallTime'], 0)
    }
    numbers(transmission, ['finalDrive', 'efficiency', 'clutchCapacity', 'upshiftRpm',
        'downshiftRpm', 'torsenBiasRatio'], Number.EPSILON)
    numbers(transmission, ['upshiftDelay', 'downshiftDelay', 'inertia', 'cutoffTime', 'frontShare'], 0)
    const { gearRatios, reverse, frontShare, frontDifferential, centerDifferential, automatic, blip } = transmission
    requireValue(['transfer', 'difference'].includes(transmission.lockBasis), 'смысл коэффициента блокировки')
    if (transmission.clutchHalfTorqueSlip !== undefined) {
        numbers(transmission, ['clutchHalfTorqueSlip'], Number.EPSILON)
    }
    if (automatic) {
        if (automatic.engagementExponent !== undefined) numbers(automatic, ['engagementExponent'], Number.EPSILON)
        numbers(automatic, ['minClutchRpm', 'maxClutchRpm', 'slipThreshold', 'cutoffTime'], 0)
        requireValue(automatic.minClutchRpm < automatic.maxClutchRpm
            && automatic.maxClutchRpm < engine.revLimit && automatic.slipThreshold > 0, 'пороги автомата')
    }
    if ('shiftClutch' in transmission) {
        for (const release of [transmission.shiftClutch?.up, transmission.shiftClutch?.down]) {
            if (release === null) continue
            numbers(release, ['start', 'end'], 0)
            requireValue(release.start < release.end, 'интервал отпускания сцепления')
        }
    } else {
        numbers(transmission, ['engagementTime'], Number.EPSILON)
        if (transmission.downshiftRelease !== undefined) numbers(transmission, ['downshiftRelease'], 0)
    }
    if (blip) {
        numbers(blip, ['rise', 'hold', 'end', 'level'], 0)
        requireValue(blip.rise <= blip.hold && blip.hold < blip.end && blip.level <= 1, 'перегазовку')
    }
    requireValue(Number.isFinite(reverse) && reverse < 0 && Array.isArray(gearRatios) && gearRatios.length > 0
        && gearRatios.every(x => Number.isFinite(x) && x > 0), 'передачи')
    requireValue(transmission.efficiency <= 1 && frontShare <= 1 && transmission.torsenBiasRatio >= 1
        && (frontShare === 0 || frontShare === 1 || !!frontDifferential && !!centerDifferential), 'привод')
    for (const diff of [frontDifferential, centerDifferential]) {
        if (diff) numbers(diff, ['drive', 'coast', 'preload'], 0)
    }
    numbers(brakes, ['torque', 'frontShare', 'handbrakePerWheel'], 0)
    requireValue(brakes.frontShare <= 1, 'баланс тормозов')
    if (brakes.thermal !== undefined) {
        for (const axle of [brakes.thermal?.front, brakes.thermal?.rear]) {
            numbers(axle, ['torqueK', 'coolTransfer', 'coolSpeedFactor'], 0)
            curve(axle.performance)
            requireValue(axle.performance.every(([, factor]) => factor >= 0), 'эффективность тормозов')
        }
    }
    if (brakes.abs) numbers(brakes.abs, ['slip', 'frequency'], Number.EPSILON)
    if (brakes.tc) {
        numbers(brakes.tc, ['slip', 'frequency'], Number.EPSILON)
        numbers(brakes.tc, ['minSpeed'], 0)
    }
    requireValue((!setup.abs || !!brakes.abs) && (!setup.tc || !!brakes.tc), 'наличие помощников')
    numbers(setup, ['lsdPreload', 'lsdDrive', 'lsdCoast', 'tcStrength'], 0)
    numbers(setup, ['pressure'], Number.EPSILON)
    if (setup.rearPressure !== undefined) numbers(setup, ['rearPressure'], Number.EPSILON)
    requireValue(['torsen', 'open', 'lsd', 'locked'].includes(setup.differential)
        && typeof setup.abs === 'boolean' && typeof setup.tc === 'boolean', 'настройки')
    numbers(profile, ['dragArea'], 0)
    for (const wing of profile.wings) {
        numbers(wing, ['area'], Number.EPSILON)
        numbers(wing, ['angle', 'yawLiftGain'])
        point(wing.position)
        curve(wing.drag)
        curve(wing.lift)
        if (wing.heightDrag) curve(wing.heightDrag)
        if (wing.heightLift) curve(wing.heightLift)
        for (const control of wing.controllers) {
            numbers(control, ['filterTime'], 0)
            numbers(control, ['minAngle', 'maxAngle'])
            requireValue(['brake', 'speed', 'throttle'].includes(control.input) && control.minAngle <= control.maxAngle
                && ['add', 'multiply'].includes(control.operation), 'управление крылом')
            curve(control.curve)
        }
    }
}
