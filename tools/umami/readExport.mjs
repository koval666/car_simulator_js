import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { parse } from 'csv-parse'

const website = '373540da-b820-46ac-b09c-0320a4718720'
const relevant = /^(room_(search|entry|shared)|(?:solo|room)_(start|session|progress)|relay_health|simulation_interruption|track_load_error)$/
const fields = new Set(('version track result available preview ms action stage role minutes repeat activeSeconds fps bots '
    + 'interruptions reason recoveries maxRecoveryMs recovering hostChanges viaBackup mode cause lagMs inputAgeMs '
    + 'relay searchTotalMs searchMaxMs missingListings comparedListings mismatches comparisons').split(' '))
const counter = /^(search|subscribe|publish|refresh|signal)(_(ok|blocked|restricted|rate-limited|timeout|error))?$/

function clean(value) {
    return value === '\\N' ? '' : value
}

function classify(keys) {
    const has = name => keys.includes(name)
    if (has('datakey') && (has('websiteeventid') || has('eventid'))) return 'properties'
    if (has('eventname') && has('createdat') && (has('eventid') || has('id'))) return 'events'
    if (has('device') && (has('sessionid') || has('id'))) return 'sessions'
}

async function readTable(path, consume) {
    let type
    const streams = [createReadStream(path)]
    if (/\.gz$/i.test(path)) streams.push(createGunzip())
    const csv = parse({
        bom: true, skip_empty_lines: true,
        columns(headers) {
            const keys = headers.map(h => h.trim().toLowerCase().replaceAll('_', ''))
            type = classify(keys)
            return keys
        }
    })
    try {
        await pipeline(...streams, csv, async rows => {
            for await (const row of rows) {
                if (type && (!row.websiteid || row.websiteid === website)) consume(type, row)
            }
        })
    } catch (error) {
        throw new Error('Ошибка чтения CSV, строка ' + (error.lines ?? '?') + ' (' + (error.code ?? 'формат') + ')')
    }
    return type
}

function eventTime(value) {
    const date = value.trim().replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')
    const utc = /(?:Z|[+-]\d\d:?\d\d)$/i.test(date) ? date : date + 'Z'
    const time = Date.parse(utc)
    if (!Number.isFinite(time)) throw new Error('Неизвестный формат даты события.')
    return time
}

export async function readExport(dir, { start, end, version }) {
    const files = (await readdir(dir, { recursive: true })).filter(path => /\.csv(?:\.gz)?$/i.test(path))
    if (!files.length) throw new Error('CSV не найдены. Распакуйте ZIP или укажите папку с CSV через --dir.')
    const events = new Map()
    const devices = new Map()
    const properties = []
    let hasEvents = false

    for (const file of files) {
        const path = join(dir, file)
        const type = await readTable(path, (type, row) => {
            if (type === 'sessions') devices.set(row.sessionid || row.id, clean(row.device))
            if (type !== 'events' || !relevant.test(row.eventname)) return
            const time = eventTime(row.createdat)
            if (time < start || time >= end) return
            const id = row.eventid || row.id
            if (!id) throw new Error('В выгрузке отсутствует ключ события.')
            events.set(id, { name: row.eventname, device: clean(row.device), session: row.sessionid, data: Object.create(null) })
        })
        if (type === 'events') hasEvents = true
        if (type === 'properties') properties.push(path)
    }
    if (!hasEvents || !properties.length) throw new Error('Нужны CSV событий и свойств Umami с заголовками.')

    for (const path of properties) {
        await readTable(path, (_, row) => {
            const event = events.get(row.websiteeventid || row.eventid)
            if (!event || !(fields.has(row.datakey) || counter.test(row.datakey))) return
            const value = clean(row.stringvalue) || clean(row.numbervalue) || clean(row.value)
            if (value) event.data[row.datakey] = value
        })
    }
    const selected = []
    let missingVersion = 0
    let unmatched = 0
    for (const { name, data, device, session } of events.values()) {
        if (!Object.keys(data).length) {
            unmatched++
            continue
        }
        if (!data.version) missingVersion++
        const build = data.version?.split(' ')[0] || 'без версии'
        if (!version || version === build) {
            selected.push({ name, data, build, device: device || devices.get(session) || 'неизвестно' })
        }
    }
    if (unmatched && unmatched === events.size) throw new Error('Не удалось сопоставить свойства с событиями. Проверьте формат выгрузки.')
    return { selected, missingVersion, unmatched, total: events.size }
}
