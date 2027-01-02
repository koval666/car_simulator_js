import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { kPaPerPsi } from '../../src/vehicle/profile.ts'
import { parseIni } from './data.mjs'

export function readSodiSetup(data, carId, path) {
    const setup = parseIni(path, file => readFileSync(file, 'utf8'))
    if (!['ad_sodi_rt10', 'ad_sodi_rt10_gx390'].includes(carId) || setup.section('CAR').text('MODEL') !== carId) {
        throw new Error('Настройка Sodi не соответствует модели ' + carId)
    }

    const wheels = ['LF', 'RF', 'LR', 'RR']
    const limits = data.ini('setup.ini', {
        includeSections: ['GEAR_1', 'FINAL_GEAR_RATIO', 'FRONT_BIAS',
            ...wheels.flatMap(wheel => ['PRESSURE_' + wheel, 'CAMBER_' + wheel])],
        separator: /^\/{2,}$/
    })
    const value = key => setup.section(key).number('VALUE')
    function setting(key, scale = 1) {
        const section = limits.section(key)
        const clicks = value(key)
        const result = clicks / scale
        if (section.flag('SHOW_CLICKS') || section.number('STEP') !== 1 || !Number.isInteger(clicks)
            || result < section.number('MIN') || result > section.number('MAX')) {
            throw new Error('Недопустимая настройка Sodi ' + key)
        }
        return result
    }
    function axle(left, right) {
        const pressure = setting('PRESSURE_' + left)
        if (pressure !== setting('PRESSURE_' + right)) throw new Error('Давление на оси должно совпадать')
        const camber = [left, right].map(wheel => setting('CAMBER_' + wheel, 10) * Math.PI / 180)
        return { pressure: pressure * kPaPerPsi, camber }
    }

    return {
        name: basename(path),
        compound: value('TYRES'),
        fuel: value('FUEL'),
        frontShare: setting('FRONT_BIAS') / 100,
        first: data.ratioAt(limits.section('GEAR_1').text('RATIOS'), value('INTERNAL_GEAR_2')),
        finalDrive: data.ratioAt(limits.section('FINAL_GEAR_RATIO').text('RATIOS'), value('FINAL_RATIO')),
        wheels: { front: axle('LF', 'RF'), rear: axle('LR', 'RR') }
    }
}
