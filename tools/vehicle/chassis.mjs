import { openWheelDimensions } from '../../src/vehicle/openWheel.ts'
import { staticHubGeometry } from '../../src/vehicle/kinematics.ts'
import { kPaPerPsi, rotateBodyVector, verticalRate } from '../../src/vehicle/profile.ts'
import { prepareKinematics, prepareStrutLength } from './kinematics.ts'
import { readStockCamber } from './alignment.mjs'

const radians = Math.PI / 180

function readTire(tyres, name, curves) {
    const tire = tyres.section(name)
    const thermal = tyres.section('THERMAL_' + name)
    const width = tire.number('WIDTH')
    const radius = tire.number('RADIUS')
    const rate = tire.number('RATE')
    const idealPressure = tire.number('PRESSURE_IDEAL') * kPaPerPsi
    return {
        width, radius, rate,
        inertia: tire.number('ANGULAR_INERTIA'),
        damping: tire.number('DAMP'),
        halfPatchWidth: width * .375,
        rollingResistance: tire.number('ROLLING_RESISTANCE_0') / 1000,
        coldPressure: tire.number('PRESSURE_STATIC') * kPaPerPsi,
        compound: {
            name: tire.text('NAME'),
            referenceLoad: tire.number('FZ0'),
            gripX: tire.number('DX_REF'),
            gripY: tire.number('DY_REF'),
            loadExponentX: tire.number('LS_EXPX'),
            loadExponentY: tire.number('LS_EXPY'),
            relaxationLength: tire.number('RELAXATION_LENGTH'),
            limitAngle: tire.number('FRICTION_LIMIT_ANGLE') * radians,
            speedSensitivity: tire.number('SPEED_SENSITIVITY'),
            camberGain: tire.number('CAMBER_GAIN'),
            camberLinear: tire.number('DCAMBER_0'),
            camberQuadratic: tire.number('DCAMBER_1'),
            falloffLevel: tire.number('FALLOFF_LEVEL'),
            falloffSpeed: tire.number('FALLOFF_SPEED'),
            idealPressure,
            referencePressure: idealPressure,
            pressureRate: tire.number('PRESSURE_SPRING_GAIN') / kPaPerPsi,
            pressureGrip: tire.number('PRESSURE_D_GAIN') / kPaPerPsi,
            pressureRolling: tire.number('PRESSURE_RR_GAIN') / kPaPerPsi,
            rollingSpeed: tire.number('ROLLING_RESISTANCE_1') / 1000,
            rollingSlip: tire.number('ROLLING_RESISTANCE_SLIP') / 1000,
            ...(tire.fields.has('FLEX_GAIN') && { rollingFlexGain: tire.number('FLEX_GAIN') }),
            wear: (curves?.wear ?? tire.curve('WEAR_CURVE')).map(([distance, percent]) => [distance, percent / 100]),
            temperature: curves?.temperature ?? thermal.curve('PERFORMANCE_CURVE')
        }
    }
}

function readForces(section, path, provenance) {
    const bumpDamping = section.number('DAMP_BUMP')
    const bumpThreshold = section.number('DAMP_FAST_BUMPTHRESHOLD')
    const singleRate = bumpThreshold === 0 && section.fields.get('DAMP_FAST_BUMP') === ''
    if (singleRate) {
        provenance[path + '.fastBumpDamping'] = {
            kind: 'estimate',
            detail: section.source + ' при пустом DAMP_FAST_BUMP и нулевом DAMP_FAST_BUMPTHRESHOLD для всего сжатия принят DAMP_BUMP=' + bumpDamping
        }
    }

    return {
        rate: section.number('SPRING_RATE'),
        progressiveRate: section.number('PROGRESSIVE_SPRING_RATE'),
        bumpDamping,
        fastBumpDamping: singleRate ? bumpDamping : section.number('DAMP_FAST_BUMP'),
        bumpThreshold,
        reboundDamping: section.number('DAMP_REBOUND'),
        fastReboundDamping: section.number('DAMP_FAST_REBOUND'),
        reboundThreshold: section.number('DAMP_FAST_REBOUNDTHRESHOLD'),
        stopRate: section.number('BUMP_STOP_RATE'),
        stopBump: section.number('BUMPSTOP_UP'),
        stopDroop: section.number('BUMPSTOP_DN')
    }
}

function readToeOut(section, setup, left, right) {
    const source = section.number('TOE_OUT')
    const a = setup?.optional('TOE_OUT_' + left)
    const b = setup?.optional('TOE_OUT_' + right)
    if (!a && !b) return { source, value: source }
    if (!a || !b) throw new Error('Для симметричного схождения нужны обе настройки TOE_OUT_' + left + ' и TOE_OUT_' + right)

    const min = a.number('MIN')
    const max = a.number('MAX')
    const step = a.number('STEP')
    if (min !== b.number('MIN') || max !== b.number('MAX') || step !== b.number('STEP')) {
        throw new Error('Разные диапазоны схождения в ' + a.source + ' и ' + b.source + ' не поддерживаются')
    }
    if (![min, max, step].every(Number.isSafeInteger) || min > max || step <= 0) {
        throw new Error('Проверьте целые MIN, MAX и положительный STEP в ' + a.source + ' и ' + b.source)
    }

    const last = Math.floor((max - min) / step)
    const units = source * 100000
    const roundingError = Math.abs(units) * Number.EPSILON
    const nearest = Math.round((units - min + roundingError) / step)
    const index = Math.max(0, Math.min(last, nearest))
    const nominal = (min + index * step) / 100000
    const preserveSource = (max - min) % step !== 0 && source >= min / 100000 && source <= max / 100000
    return { source, value: preserveSource ? source : nominal, grid: { min, max, step, index, nominal, preserveSource } }
}

function readLinkage(section, rackTravelPerDegree, toeOut, camber) {
    const type = section.text('TYPE')
    if (type !== 'DWB' && type !== 'STRUT') throw new Error('Ожидается DWB или STRUT в ' + section.source)

    const rimOffset = section.number('RIM_OFFSET', 0)
    function readHubPoint(name) {
        const [x, y, z] = section.point(name)
        return [x - rimOffset, y, z]
    }

    const upper = type === 'STRUT' ? {
        strutCar: readHubPoint('STRUT_CAR'),
        strutTyre: readHubPoint('STRUT_TYRE')
    } : {
        upperFront: readHubPoint('WBCAR_TOP_FRONT'),
        upperRear: readHubPoint('WBCAR_TOP_REAR'),
        upperJoint: readHubPoint('WBTYRE_TOP')
    }
    return {
        ...upper,
        lowerFront: readHubPoint('WBCAR_BOTTOM_FRONT'),
        lowerRear: readHubPoint('WBCAR_BOTTOM_REAR'),
        lowerJoint: readHubPoint('WBTYRE_BOTTOM'),
        rack: readHubPoint('WBCAR_STEER'),
        tieRod: readHubPoint('WBTYRE_STEER'),
        toeOut,
        staticCamber: camber * radians,
        rackTravelPerDegree
    }
}

function readAxle(suspensions, name, tire, rackTravelPerDegree, toeOut, camber, provenance) {
    const section = suspensions.section(name)
    const heave = suspensions.optional('HEAVE_' + name)
    const spring = readForces(section, name.toLowerCase() + '.spring', provenance)
    const liveAxle = name === 'REAR' && section.text('TYPE') === 'AXLE'
    if (liveAxle) {
        if (toeOut || camber) throw new Error('Для AXLE ожидаются нулевые схождение и развал')
        provenance['rear.linkage,rear.wheelMass,rear.antiRollRate'] = {
            kind: 'estimate',
            detail: 'AXLE с вертикальным ходом ступиц и общим наклоном по разности ходов. Без смещения от тяг и реакции от крутящего момента. '
                + 'HUB_MASS отнесена ко всему мосту и поделена пополам. При отсутствии ARB.REAR принято 0'
        }
    }
    return {
        track: section.number('TRACK'),
        wheelMass: section.number('HUB_MASS') / (liveAxle ? 2 : 1),
        ...(liveAxle && { liveAxle }),
        bump: spring.stopBump + .02,
        droop: spring.stopDroop + .02,
        antiRollRate: suspensions.section('ARB').number(name, liveAxle ? 0 : undefined),
        leverageGain: 0,
        camberGain: 0,
        spring,
        heave: heave && readForces(heave, name.toLowerCase() + '.heave', provenance),
        tire,
        linkage: liveAxle ? undefined : readLinkage(section, rackTravelPerDegree, toeOut, camber)
    }
}

function readFloorColliders(ini, referenceHeight, drySprungCenterZ) {
    return ini.numbered('COLLIDER').map(section => {
        const [x, y, z] = section.point('CENTRE')
        return { center: [-x, referenceHeight + y, drySprungCenterZ - z], size: section.point('SIZE') }
    })
}

function prepareStrutForce(axle, rod) {
    const length = prepareStrutLength(axle.linkage)
    const initialLength = length(0)

    return travel => {
        const step = 1e-4
        const before = travel - step
        const after = travel + step
        const motionRatio = (length(before) - length(after)) / (after - before)
        if (!(motionRatio > 0)) throw new Error('Стойка STRUT не сжимается при подъёме ступицы')

        const compression = rod + initialLength - length(travel)
        const rate = axle.spring.rate + axle.spring.progressiveRate * Math.max(0, compression)
        return rate * compression * motionRatio
    }
}

function estimateStrutTravel(axle, sprungLoad, springForce, heaveRod) {
    const heaveRate = axle.heave?.rate ?? 0
    const force = travel => springForce(travel) + heaveRate * (heaveRod + travel)
    let low = -axle.droop, high = axle.bump
    if (force(low) > sprungLoad || force(high) < sprungLoad) {
        throw new Error('Равновесие STRUT вне диапазона хода подвески')
    }

    for (let i = 0; i < 32; i++) {
        const travel = (low + high) / 2
        const error = force(travel) - sprungLoad
        if (Math.abs(error) < .01) return travel
        if (error > 0) high = travel
        else low = travel
    }
    throw new Error('Не сходится статическое равновесие STRUT')
}

function buildSpringForceDelta(axle, restTravel, springForce) {
    const restForce = springForce(restTravel)
    const delta = travel => springForce(restTravel + travel) - restForce
    const step = Math.min(1e-4, axle.droop, axle.bump)
    const stiffness = (delta(step) - delta(-step)) / (2 * step)
    if (!(stiffness > 0)) throw new Error('Неположительная жёсткость стойки в покое')

    let points = [[-axle.droop, delta(-axle.droop)], [0, 0], [axle.bump, delta(axle.bump)]]
    for (let steps = 1; ; steps *= 2) {
        const refined = [points[0]]
        let forceError = 0
        let stiffnessError = 0
        for (let i = 1; i < points.length; i++) {
            const [x0, y0] = points[i - 1]
            const [x1, y1] = points[i]
            const travel = (x0 + x1) / 2
            const force = delta(travel)
            refined.push([travel, force], points[i])
            forceError = Math.max(forceError, Math.abs(force - (y0 + y1) / 2))
            if (x0 === 0 || x1 === 0) {
                const slope = (y1 - y0) / (x1 - x0)
                stiffnessError = Math.max(stiffnessError, Math.abs(slope / stiffness - 1))
            }
        }

        if (steps >= 16 && forceError <= .25 && stiffnessError <= .01) return points
        if (steps === 128) {
            throw new Error(`Погрешность силы в таблице ${forceError} Н, жёсткости в покое ${100 * stiffnessError}%`)
        }
        points = refined
    }
}

function loadAxle(suspensions, name, axle, axleMass, centerAngle, provenance, wheelSetup) {
    const section = suspensions.section(name)
    const { tire, spring, heave, wheelMass } = axle
    const load = axleMass * 9.81 / 2
    const tireRate = verticalRate(tire, wheelSetup?.pressure ?? tire.coldPressure)
    if (wheelSetup) {
        tire.rate = tireRate
        tire.coldPressure = wheelSetup.pressure
    }

    const deflection = load / tireRate
    const loadedRadius = tire.radius - deflection
    tire.halfPatchLength = Math.sqrt(deflection * (2 * tire.radius - deflection)) * .8

    const heaveRate = heave?.rate ?? 0
    const rate = spring.rate + heaveRate
    if (!(rate > 0)) throw new Error('Проверьте жёсткость подвески ' + name)

    const rod = section.number('ROD_LENGTH', 0)
    const heaveRod = heave ? suspensions.section('HEAVE_' + name).number('ROD_LENGTH', 0) : 0
    const sprungLoad = load - wheelMass * 9.81
    let travel, springForceDelta
    if (axle.linkage && 'strutCar' in axle.linkage && spring.rate > 0) {
        try {
            const springForce = prepareStrutForce(axle, rod)
            travel = estimateStrutTravel(axle, sprungLoad, springForce, heaveRod)
            springForceDelta = buildSpringForceDelta(axle, travel, springForce)
        } catch (error) {
            throw new Error(name + ' STRUT. ' + error.message, { cause: error })
        }
    } else {
        travel = (sprungLoad - spring.rate * rod - heaveRate * heaveRod) / rate
    }

    if (spring.stopBump < 0) {
        if (spring.stopBump < travel || travel < -spring.stopDroop || springForceDelta || heave) {
            throw new Error('Проверьте исходные упоры подвески ' + name)
        }
        spring.stopBump -= travel
        spring.stopDroop += travel
        axle.bump = spring.stopBump + .02
        axle.droop = spring.stopDroop + .02
        provenance[name.toLowerCase() + '.spring.stopBump,stopDroop'] = {
            kind: 'estimate', detail: 'Отрицательный BUMPSTOP_UP. Ходы до обоих упоров пересчитаны от статического положения ступицы ' + travel + ' м'
        }
    }
    if (axle.linkage) axle.kinematics = prepareKinematics(axle.linkage, axle.bump, axle.droop, centerAngle)
    if (springForceDelta) axle.springForceDelta = springForceDelta
    if (wheelSetup) {
        axle.kinematics.camberOffset = wheelSetup.camber.map(angle => angle - axle.linkage.staticCamber)
    }
    const left = staticHubGeometry(axle, load, tireRate)
    const right = wheelSetup ? staticHubGeometry(axle, load, tireRate, true) : left
    const hubHeight = (left.hubHeight + right.hubHeight) / 2
    const height = loadedRadius - section.number('BASEY') - travel
    return { loadedRadius, travel, height, hubHeight }
}

function prepareBodyPose(wheelbase, dryFrontShare, axleHeights, fuelPosition, fuelShare) {
    const { front, rear } = axleHeights
    const sin = (front.height - rear.height) / wheelbase
    if (!(Math.abs(sin) < 1)) throw new Error('Высоты над осями несовместимы с длиной базы')
    const pitch = Math.asin(sin)
    const tank = rotateBodyVector(fuelPosition, pitch)
    const height = front.height * dryFrontShare + rear.height * (1 - dryFrontShare)
    const modelZ = wheelbase * (.5 - dryFrontShare)
    const origin = [0, height, modelZ + fuelShare * (fuelPosition[2] - tank[2])]
    const pose = { origin, pitch, dryFrontShare }
    return { pose, tank, modelZ }
}

function readRidePoints(ride, pose, wheelbase) {
    const { origin, pitch, dryFrontShare } = pose
    function pickup(field, z) {
        const [, dy, dz] = rotateBodyVector([0, ride.number(field), z], pitch)
        return [0, origin[1] + dy, origin[2] + dz]
    }
    return {
        front: pickup('PICKUP_FRONT_HEIGHT', wheelbase * (dryFrontShare - 1)),
        rear: pickup('PICKUP_REAR_HEIGHT', wheelbase * dryFrontShare)
    }
}

function bodyInertia([w, h, l], dryMass, fuelMass, [x, y, z], pitch) {
    const factor = dryMass / 12
    const reducedMass = dryMass * fuelMass / (dryMass + fuelMass)
    const yy = factor * (w ** 2 + l ** 2)
    const zz = factor * (w ** 2 + h ** 2)
    const sin = Math.sin(pitch), cos = Math.cos(pitch)
    return {
        sprungInertia: [
            factor * (h ** 2 + l ** 2) + reducedMass * (y ** 2 + z ** 2),
            yy * cos ** 2 + zz * sin ** 2 + reducedMass * (x ** 2 + z ** 2),
            zz * cos ** 2 + yy * sin ** 2 + reducedMass * (x ** 2 + y ** 2)
        ],
        sprungInertiaYZ: (yy - zz) * sin * cos - reducedMass * y * z
    }
}

function loadBody(car, suspensions, front, rear, fuel, colliders, centerAngle, provenance, wheels) {
    const tank = car.optional('FUEL')
    const litres = fuel ?? tank?.number('FUEL') ?? 0
    if (!Number.isFinite(litres) || litres < 0 || litres > (tank?.number('MAX_FUEL') ?? 0)) {
        throw new Error('Проверьте объём топлива и вместимость бака в car.ini')
    }
    const [x, y, z] = litres ? car.section('FUELTANK').point('POSITION') : [0, 0, 0]
    const fuelMass = litres * .745
    const dryMass = car.section('BASIC').number('TOTALMASS')
    const drySprungMass = dryMass - 2 * (front.wheelMass + rear.wheelMass)
    const wheelbase = suspensions.section('BASIC').number('WHEELBASE')
    const drySprungFrontShare = suspensions.section('BASIC').number('CG_LOCATION')
    if (!(drySprungMass > 0)) throw new Error('TOTALMASS должна превышать сумму четырёх HUB_MASS')
    if (!(wheelbase > 0 && drySprungFrontShare > 0 && drySprungFrontShare < 1)) {
        throw new Error('Проверьте WHEELBASE и CG_LOCATION в suspensions.ini')
    }

    const mass = dryMass + fuelMass
    const sprungMass = drySprungMass + fuelMass
    const frontWeightShare = (sprungMass * drySprungFrontShare + 2 * front.wheelMass + fuelMass * z / wheelbase) / mass
    const axleHeights = {
        front: loadAxle(suspensions, 'FRONT', front, mass * frontWeightShare, centerAngle, provenance, wheels?.front),
        rear: loadAxle(suspensions, 'REAR', rear, mass * (1 - frontWeightShare), centerAngle, provenance, wheels?.rear)
    }
    const { pose, tank: tankOffset, modelZ } = prepareBodyPose(
        wheelbase, drySprungFrontShare, axleHeights, [-x, y, -z], fuelMass / sprungMass)
    const referenceHeight = pose.origin[1]
    const centerShift = [
        0,
        (fuelMass * tankOffset[1] + 2 * front.wheelMass * (axleHeights.front.hubHeight - referenceHeight)
            + 2 * rear.wheelMass * (axleHeights.rear.hubHeight - referenceHeight)) / mass,
        wheelbase * (.5 - frontWeightShare) - pose.origin[2]
    ]

    const dimensions = car.section('BASIC').point('INERTIA')
    const [w, h, l] = dimensions
    if (Math.min(w, h, l) <= 0) throw new Error('Некорректные размеры INERTIA в car.ini')
    const length = Math.max(l, wheelbase + 2 * Math.max(front.tire.radius, rear.tire.radius))
    const width = Math.max(w, front.track + front.tire.width, rear.track + rear.tire.width)
    const body = {
        length, width, height: h, wheelbase, frontOverhang: (length - wheelbase) / 2,
        mass, frontWeightShare, massCenterHeight: referenceHeight + centerShift[1],
        ...bodyInertia(dimensions, drySprungMass, fuelMass, tankOffset, pose.pitch),
        mountHeight: referenceHeight + .08, pose
    }
    const ride = car.optional('RIDE')
    if (ride) body.ridePoints = readRidePoints(ride, pose, wheelbase)
    if (colliders) body.floorColliders = readFloorColliders(colliders, referenceHeight, modelZ)
    return { body, litres, centerShift, axleHeights }
}

function estimateOpenWheelFloor(ride, body, front, rear) {
    const bottom = ride.number('PICKUP_FRONT_HEIGHT')
    if (bottom !== ride.number('PICKUP_REAR_HEIGHT')) {
        throw new Error('Для разных высот RIDE нужны опоры днища из colliders.ini')
    }
    const width = Math.min(front.track - front.tire.width, rear.track - rear.tire.width)
    const thickness = body.height * .045
    return {
        center: [0, body.pose.origin[1] + bottom + thickness / 2, 0],
        size: [width, thickness, body.wheelbase]
    }
}

function openWheelShell(body, front) {
    const shape = openWheelDimensions(body, front)
    const points = [
        [0, body.height, shape.intakeZ],
        [0, shape.noseTop, -body.wheelbase / 2]
    ]
    for (const side of [-1, 1]) {
        points.push(
            [side * shape.wingHalfWidth, shape.wingBottom, shape.nose],
            [side * shape.cockpitHalfWidth, shape.cockpitFrontTop, shape.cockpitFrontZ],
            [side * shape.cockpitHalfWidth, shape.cockpitRearTop, shape.cockpitRearZ],
            [side * shape.rearWingHalfWidth, shape.rearWingTop, shape.tail]
        )
    }
    return points
}

export function readChassis(data, car, tyres, options) {
    const { compound, fuel, bodyStyle, measureBody, alignment, axleTyreCurves, wheels } = options
    const suspensions = data.ini('suspensions.ini', {
        includeSections: ['HEADER', 'BASIC', 'ARB', 'FRONT', 'REAR', 'HEAVE_FRONT', 'HEAVE_REAR', 'AXLE']
    })
    const index = compound ?? tyres.optional('COMPOUND_DEFAULT')?.number('INDEX') ?? 0
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Некорректный индекс состава шин')
    const suffix = index ? '_' + index : ''
    const controls = car.section('CONTROLS')
    const curves = axle => axleTyreCurves ? {
        wear: data.lut('tyre_wearcurve_' + axle + '.lut'),
        temperature: data.lut('tyre_perfcurve_' + axle + '.lut')
    } : undefined
    const frontTire = readTire(tyres, 'FRONT' + suffix, curves('front'))
    const rearTire = readTire(tyres, 'REAR' + suffix, curves('rear'))
    const includeSections = ['TOE_OUT_LF', 'TOE_OUT_RF', 'TOE_OUT_LR', 'TOE_OUT_RR']
    if (alignment) includeSections.push('CAMBER_LF', 'CAMBER_RF', 'CAMBER_LR', 'CAMBER_RR')
    const setup = data.optional('setup.ini', { includeSections, separator: /^\/{2,}$/ })
    const toeOut = {
        front: readToeOut(suspensions.section('FRONT'), setup, 'LF', 'RF'),
        rear: readToeOut(suspensions.section('REAR'), setup, 'LR', 'RR')
    }
    const sourceCamber = {
        front: suspensions.section('FRONT').number('STATIC_CAMBER'),
        rear: suspensions.section('REAR').number('STATIC_CAMBER')
    }
    const recordedCamber = alignment && readStockCamber(alignment, setup, toeOut)
    const camber = recordedCamber ?? sourceCamber
    const provenance = {}
    if (axleTyreCurves) {
        provenance['tire.compound.wear,tire.compound.temperature'] = {
            kind: 'estimate',
            detail: 'По --axle-tyre-curves взяты tyre_wearcurve и tyre_perfcurve для front и rear вместо ссылок tyres.ini'
        }
    }
    const front = readAxle(suspensions, 'FRONT', frontTire, controls.number('LINEAR_STEER_ROD_RATIO'),
        toeOut.front.value, camber.front, provenance)
    const rear = readAxle(suspensions, 'REAR', rearTire, 0, toeOut.rear.value, camber.rear, provenance)

    const lock = controls.number('STEER_LOCK')
    const ratio = Math.abs(controls.number('STEER_RATIO'))
    if (!ratio || lock <= 0 || lock / ratio >= 90) throw new Error('Проверьте STEER_LOCK и STEER_RATIO в car.ini')
    const { lowerJoint, strutCar, upperJoint } = front.linkage
    const top = strutCar ?? upperJoint
    const steering = {
        lock, centerAngle: lock / ratio,
        caster: Math.atan2(lowerJoint[2] - top[2], top[1] - lowerJoint[1]),
        torqueShare: 1
    }

    const colliders = data.optional('colliders.ini')
    const { body, litres, centerShift, axleHeights } = loadBody(
        car, suspensions, front, rear, fuel, colliders, steering.centerAngle, provenance, wheels)
    if (measureBody) Object.assign(body, measureBody(body, front, rear))
    if (bodyStyle === 'open-wheel') {
        if (!colliders && body.ridePoints) {
            body.floorColliders = [estimateOpenWheelFloor(car.section('RIDE'), body, front, rear)]
            provenance['body.floorColliders'] = {
                kind: 'estimate',
                detail: 'Без colliders.ini плоское днище между осями на общей высоте PICKUP_FRONT_HEIGHT и PICKUP_REAR_HEIGHT из car.ini RIDE. Ширина по меньшему зазору между шинами, толщина 4,5% высоты кузова'
            }
        }
        body.shellPoints = openWheelShell(body, front)
    }
    return { index, litres, centerShift, axleHeights, toeOut, sourceCamber, recordedCamber, body, steering, front, rear, provenance }
}
