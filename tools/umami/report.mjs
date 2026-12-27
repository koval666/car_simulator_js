import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readExport } from './readExport.mjs'
import { summarize } from './summary.mjs'

function day(value) {
    const ms = Date.parse(value + 'T00:00:00Z')
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
        throw new Error('Дата должна иметь формат ГГГГ-ММ-ДД.')
    }
    return ms
}

async function report() {
    const { values } = parseArgs({ options: {
        dir: { type: 'string', default: join(homedir(), '.ya-gonka') },
        from: { type: 'string' }, to: { type: 'string' }, version: { type: 'string' },
        help: { type: 'boolean' }
    } })
    if (values.help) {
        console.log('npm run umami -- [--dir путь] [--from ГГГГ-ММ-ДД] [--to ГГГГ-ММ-ДД] [--version 2026.26.3]')
        console.log('По умолчанию все CSV и CSV.gz из ~/.ya-gonka, все версии и даты. Обе даты включены, UTC.')
        return
    }
    const { from, to, version, dir } = values
    const start = from === undefined ? -Infinity : day(from)
    const end = to === undefined ? Infinity : day(to) + 86400000
    if (start >= end) throw new Error('Конец периода раньше начала.')
    if (version !== undefined && !/^\d{4}\.\d+\.\d+$/.test(version)) throw new Error('Пример версии: 2026.26.3')
    const data = await readExport(dir, { start, end, version })
    const period = [from ?? 'начало выгрузки', to ?? 'конец выгрузки'].join(' — ') + ' (UTC), ' + (version ?? 'все версии')
    console.log(summarize(data, period))
}

report().catch(error => {
    console.error(error.code === 'ENOENT' ? 'Укажите папку выгрузки через --dir.' : error.message)
    process.exitCode = 1
})
