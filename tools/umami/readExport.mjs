import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { parse } from 'csv-parse'

const websites = new Set([
    '373540da-b820-46ac-b09c-0320a4718720',
    'c1849003-da3e-402e-b4ea-9f31edb69339',
])
const relevant = /^(room_(search|entry|shared)|(?:solo|room)_(start|session|progress)|relay_health|turnix_health|simulation_interruption|track_load_error)$/
const fields = new Set(('version track result available preview ms action stage role minutes repeat activeSeconds fps bots '
    + 'interruptions reason recoveries maxRecoveryMs recovering hostChanges viaBackup mode cause lagMs inputAgeMs '
    + 'relay searchTotalMs searchMaxMs missingListings comparedListings mismatches comparisons '
    + 'direct turn signal channel denied catalog directFailed recovered relayRecovered seconds enabled agreed agreedFailed '
    + 'tsAuto tsManual tsRequired tsFail tsReuse t '
    + 'source udpMs tlsMs httpStatus remainingSeconds ice701 pairs passed').split(' '))
const counter = /^(search|subscribe|publish|refresh|signal)(_(ok|blocked|restricted|rate-limited|timeout|error))?$/
const ice = /^(ice\d{1,2}|access_(ok|disabled|cancelled|timeout|network|http|invalid|expired|quota|plan)|((direct|local|remote|both)-(udp|tcp|tls|unknown)|unknown)(Ms)?)$/
const accepted = key => fields.has(key) || counter.test(key) || ice.test(key)
const summaryPart = /^summary\d+$/

function clean(value) {
    return value === '\\N' ? '' : value
}

function decodeSummary(text) {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).length) {
        throw new Error('Некорректная сводка Umami.')
    }
    return data
}

function expandEvent(name, data) {
    if (name === 'relay_health' && data.relays !== undefined) {
        const rows = Object.entries(decodeSummary(data.relays))
        if (!rows.length) throw new Error('Пустая сводка реле.')
        return rows.map(([relay, counters]) => {
            if (!['primal', 'nostr'].includes(relay) || !counters || typeof counters !== 'object'
                || Array.isArray(counters) || !Object.keys(counters).some(key => counter.test(key))
                || !Object.values(counters).every(n => Number.isSafeInteger(n) && n >= 0)) {
                throw new Error('Некорректные счётчики реле.')
            }
            return { ...counters, relay }
        })
    }
    const parts = Object.keys(data).filter(key => summaryPart.test(key))
    if (parts.length) {
        if (data.summary !== undefined || parts.some((_, i) => data['summary' + i] === undefined)) {
            throw new Error('Нарушена нумерация частей сводки Umami.')
        }
        data.summary = parts.map((_, i) => data['summary' + i]).join('')
    }
    if (data.summary === undefined) return [data]
    const { summary, ...dimensions } = data
    const metrics = decodeSummary(summary)
    if (metrics.ice0 && typeof metrics.ice0 === 'object' && !Array.isArray(metrics.ice0)) {
        metrics.ice0 = JSON.stringify(metrics.ice0)
    }
    if (!Object.keys(metrics).some(key => fields.has(key))
        || !Object.values(metrics).every(value => ['number', 'string'].includes(typeof value))) {
        throw new Error('Некорректные показатели Umami.')
    }
    return [{ ...metrics, ...dimensions }]
}

function classify(keys) {
    const has = name => keys.includes(name)
    if (has('datakey') && (has('websiteeventid') || has('eventid'))) return 'properties'
    if (has('datakey') && has('sessionid')) return 'sessionData'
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
                if (type && (!row.websiteid || websites.has(row.websiteid))) consume(type, row)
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
    const usage = new Map()
    let undated = 0
    function recordUsage(type, row, time, eventName) {
        const month = new Date(time).toISOString().slice(0, 7)
        if (!usage.has(month)) {
            usage.set(month, { views: 0, custom: 0, properties: 0, sessionData: 0, turnix: 0, byName: new Map() })
        }
        const totals = usage.get(month)
        const name = clean(row.eventname) || eventName
        const field = type === 'events' ? (name ? 'custom' : 'views') : type
        totals[field]++
        if (name === 'turnix_health') totals.turnix++
        if (name && /^[a-z][a-z0-9_]{0,63}$/.test(name)) {
            totals.byName.set(name, (totals.byName.get(name) ?? 0) + 1)
        }
    }
    let hasEvents = false

    for (const file of files) {
        const path = join(dir, file)
        const type = await readTable(path, (type, row) => {
            if (type === 'sessions') devices.set(row.sessionid || row.id, clean(row.device))
            if (type !== 'events' && type !== 'sessionData') return
            if (!row.createdat && type === 'sessionData') {
                undated++
                return
            }
            const time = eventTime(row.createdat)
            if (time < start || time >= end) return
            recordUsage(type, row, time)
            if (type !== 'events' || !relevant.test(row.eventname)) return
            const id = row.eventid || row.id
            if (!id) throw new Error('В выгрузке отсутствует ключ события.')
            events.set(id, { name: row.eventname, device: clean(row.device), session: row.sessionid,
                tag: clean(row.tag), data: Object.create(null) })
        })
        if (type === 'events') hasEvents = true
        if (type === 'properties') properties.push(path)
    }
    if (!hasEvents || !properties.length) throw new Error('Нужны CSV событий и свойств Umami с заголовками.')

    for (const path of properties) {
        await readTable(path, (_, row) => {
            const event = events.get(row.websiteeventid || row.eventid)
            if (row.createdat) {
                const time = eventTime(row.createdat)
                if (time >= start && time < end) recordUsage('properties', row, time, event?.name)
            } else undated++
            if (!event || !(accepted(row.datakey)
                || row.datakey === 'summary' || summaryPart.test(row.datakey) || row.datakey === 'relays')) return
            const value = clean(row.stringvalue) || clean(row.numbervalue) || clean(row.value)
            if (value) event.data[row.datakey] = value
        })
    }
    const selected = []
    let selectedEvents = 0
    let missingVersion = 0
    let unmatched = 0
    for (const { name, data, device, session, tag } of events.values()) {
        if (!Object.keys(data).length) {
            unmatched++
            continue
        }
        if (!data.version && tag) data.version = tag
        if (!data.version) missingVersion++
        const build = data.version?.split(' ')[0] || 'без версии'
        if (!version || version === build) {
            selectedEvents++
            for (const metrics of expandEvent(name, data)) {
                const values = Object.create(null)
                for (const [key, value] of Object.entries(metrics)) {
                    if (accepted(key)) values[key] = String(value)
                }
                if (data.version) values.version = data.version
                selected.push({ name, data: values, build, device: device || devices.get(session) || 'неизвестно' })
            }
        }
    }
    if (unmatched && unmatched === events.size) throw new Error('Не удалось сопоставить свойства с событиями. Проверьте формат выгрузки.')
    return { selected, selectedEvents, missingVersion, unmatched, total: events.size, usage, undated }
}
