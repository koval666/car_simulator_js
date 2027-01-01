import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readBankSamples } from './fsb.mjs'
import { readBank, readEngineEvents } from './fmod.mjs'
import { measureBank } from './bankMeasurements.mjs'

export function measurementCsv(rows, bankHash, cylinders) {
    if (!rows.length) throw new Error('Нет измерений двигателя. Проверьте skipped в report.json команды vehicle:sound')
    const fields = ['index', 'name', 'group', 'measured', 'peaksHz', 'rmsDb', '400-1000']
    const lines = [[...fields, 'halfOrderPct', 'bankSha256', 'cylinders'].join(',')]
    for (const row of rows) {
        const values = fields.map(field => {
            const value = row[field]
            if (value == null || /[,\r\n"]/.test(String(value)) || typeof value === 'number' && !Number.isFinite(value)) {
                throw new Error(`Недопустимое значение ${field} у дорожки #${row.index}`)
            }
            return value
        })
        lines.push([...values, row.halfOrderPct.join(' '), bankHash, cylinders].join(','))
    }
    return lines.join('\n') + '\n'
}

export function analyzeSoundBank(directory, cylinders) {
    if (!Number.isInteger(cylinders) || cylinders < 1 || cylinders > 16) {
        throw new Error('Укажите --cylinders от 1 до 16')
    }
    const car = basename(dirname(directory))
    const bank = readFileSync(join(directory, car + '.bank'))
    const guids = readFileSync(join(directory, 'GUIDs.txt'), 'utf8')
    const bankHash = createHash('sha256').update(bank).digest('hex')
    const parsed = readBank(bank)
    const samples = readBankSamples(parsed.fsb)
    const events = readEngineEvents(parsed, guids)
    const {rows, skipped} = measureBank(samples, events, cylinders)
    const catalog = samples.map(({index, name, channels, sampleRate, pcm}) =>
        ({index, name, channels, sampleRate, frames: pcm.length / (channels * 2)}))
    return {car, bankHash, cylinders, catalog, events, rows, skipped}
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
    const {positionals, values} = parseArgs({
        options: {cylinders: {type: 'string'}}, allowPositionals: true
    })
    if (positionals.length !== 2) {
        throw new Error('node tools/vehicle/soundBank.mjs <sfx> <output-directory> --cylinders N')
    }
    const [directory, output] = positionals.map(path => resolve(path))
    const report = analyzeSoundBank(directory, Number(values.cylinders))
    const {car, bankHash, cylinders, catalog, events, rows} = report
    mkdirSync(output, {recursive: true})
    writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(output, 'measurements.csv'), measurementCsv(rows, bankHash, cylinders))
    console.log(car, {samples: catalog.length, placements: events.length, measurements: rows.length})
}
