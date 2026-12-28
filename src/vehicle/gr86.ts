import { vehicleFormat, type AxleProfile, type VehicleProfile } from './profile'
import { gr86Sound } from './gr86Sound'

function axle(track: number,
    rate: number,
    damping: number,
    leverageGain: number,
    camberGain: number,
    antiRollRate: number): AxleProfile {
    return {
        track, wheelMass: 40, bump: .08, droop: .09, leverageGain, camberGain, antiRollRate,
        spring: {
            rate, progressiveRate: 0,
            bumpDamping: damping, fastBumpDamping: damping, bumpThreshold: 0,
            reboundDamping: damping, fastReboundDamping: damping, reboundThreshold: 0,
            stopRate: 0, progressiveStopRate: 12e6, stopBump: .08 - .02, stopDroop: .09 - .02
        },
        tire: {
            width: .215, radius: .3146, inertia: 1.3, rate: 220000, damping: 240,
            rollingResistance: .012, halfPatchWidth: .08, halfPatchLength: .055, coldPressure: 230
        }
    }
}

export const gr86: VehicleProfile = {
    ...vehicleFormat,
    id: 'toyota-gr86-uk-6mt',
    revision: '1',
    name: 'Toyota GR86 UK 2022 6MT',
    sound: gr86Sound,
    provenance: {
        'body.dimensions,front.track,rear.track,steering.lock,transmission.gearRatios,transmission.reverse,transmission.finalDrive': {
            kind: 'source', detail: 'Toyota GB 2022, 6MT, мм → м и обороты от упора до упора → градусы от центра, docs/vehicles/GR86.md'
        },
        'body.frontWeightShare': { kind: 'source', detail: 'Toyota GB, заявленная развесовка 53/47' },
        'body.mass': { kind: 'estimate', detail: 'Нижняя граница снаряжённой массы UK без дополнительной загрузки' },
        'front.tire.width,rear.tire.width,front.tire.radius,rear.tire.radius': {
            kind: 'derived', detail: 'Номинальные размеры 215/40 R18'
        },
        'steering.caster': { kind: 'estimate', detail: '5°55′ по руководству GR86 2024, docs/vehicles/GR86.md' },
        'engine.torque': { kind: 'estimate', detail: '250 Н·м при 3700 и 172 кВт при 7000 об/мин по Toyota GB, остальные точки оценены' },
        'sound.tone': { kind: 'derived', detail: '32 измерения двигателя и выпуска мода GR86 Premium USDM 2.0.1, банк 6c8c04d2…c3fd3. Общая калибровка для двух видов, docs/SOUND.md' },
        'sound.cylinders': { kind: 'source', detail: 'Toyota GB, FA24, 4 цилиндра' },
        'sound.fallback': { kind: 'estimate', detail: 'Пороги тяги и сброса 220/36 Н·м, передний двигатель, общий синтез впуска, трансмиссии, шин, ветра и ударов' },
        '*': { kind: 'estimate', detail: 'Параметры игровой модели GR86 до импорта, docs/physics/PHYSICS.md' }
    },
    body: {
        length: 4.265, width: 1.775, height: 1.31, wheelbase: 2.575, frontOverhang: .86,
        mass: 1276, frontWeightShare: .53, massCenterHeight: .52,
        sprungInertia: [1750, 1900, 440], mountHeight: .60
    },
    steering: { lock: 450, centerAngle: 35, caster: (5 + 55 / 60) * Math.PI / 180, torqueShare: .446 },
    front: axle(1.52, 32000, 2600, .75, .45, 7500),
    rear: axle(1.55, 30000, 2400, .95, .65, 4500),
    engine: {
        inertia: .22, idleRpm: 850, ignitionRpm: 350, starterTorque: 45, revLimit: 7400, resumeRpm: 7200, limiterHz: 0,
        torque: [[350, 45], [850, 110], [2000, 195], [3700, 250], [5500, 235], [7000, 172000 / (7000 * (Math.PI / 30))], [7400, 215]],
        turbos: []
    },
    transmission: {
        gearRatios: [3.626, 2.189, 1.541, 1.213, 1, .767], reverse: -3.438, finalDrive: 4.1,
        efficiency: .93, clutchCapacity: 340, inertia: 0, upshiftDelay: .045, downshiftDelay: .045,
        engagementTime: .27, cutoffTime: 0, upshiftRpm: 7150, downshiftRpm: 1550,
        lockBasis: 'transfer', torsenBiasRatio: 2, frontShare: 0
    },
    brakes: {
        torque: 6000, frontShare: .65, handbrakePerWheel: 1200,
        abs: { slip: .15, frequency: 500 }, tc: { slip: .15, frequency: 500, minSpeed: 0 }
    },
    dragArea: .56,
    wings: [],
    setup: {
        differential: 'torsen', lsdPreload: 15, lsdDrive: .22, lsdCoast: .07,
        abs: true, tc: false, tcStrength: 1, pressure: 230
    }
}
