import turnFields from './turnFields.json'
type Properties = Record<string, string | number>
type Counters = Record<string, number>

const maxLength = 500

function splitProperty(key: string, value: string) {
    const parts: Properties = {}
    let index = 0
    for (let start = 0; start < value.length;) {
        let end = Math.min(start + maxLength, value.length)
        const last = value.charCodeAt(end - 1)
        if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--
        parts[key + index++] = value.slice(start, end)
        start = end
    }
    return parts
}

function summaryProperties(metrics: Properties, split: boolean) {
    const summary = JSON.stringify(metrics)
    if (summary.length <= maxLength) return { summary }
    if (!split) return metrics

    const parts = splitProperty('summary', summary)
    return Object.keys(parts).length < Object.keys(metrics).length
        || Object.values(metrics).some(value => typeof value === 'string' && value.length > maxLength)
        ? parts : metrics
}

function packTurn(stats: Counters, level: number) {
    const values = turnFields.slice(0, level).flat().map(key => stats[key] || 0)
    while (values.at(-1) === 0) values.pop()
    return [level, ...values.map(value => value ? value.toString(36) : '')].join('.')
}

function entryProperties(metrics: Properties) {
    const { http429, http503, ...base } = metrics
    const properties = summaryProperties(base, false)
    if (http429 === undefined && http503 === undefined) return properties

    const t = packTurn({ http429: Number(http429), http503: Number(http503) }, 1)
    const summary = JSON.stringify({ ...base, t })
    return summary.length <= maxLength ? { summary } : properties
}

function packRoom(metrics: Properties, ice: object): Properties {
    const combined = JSON.stringify({ ...metrics, ice0: ice })
    if (combined.length <= maxLength) return { summary: combined }

    const separate = { ...summaryProperties(metrics, true), ...splitProperty('ice', JSON.stringify(ice)) }
    const parts = splitProperty('summary', combined)
    return Object.keys(parts).length < Object.keys(separate).length ? parts : separate
}

function roomProperties(metrics: Properties, ice: string): Properties {
    const { turnStats, ...base } = JSON.parse(ice)
    const properties = packRoom(metrics, base)
    if (!turnStats) return properties

    const budget = Object.keys(properties).length
    for (let level = turnFields.length; level > 0; level--) {
        const candidate = packRoom(metrics, { ...base, t: packTurn(turnStats, level) })
        if (Object.keys(candidate).length <= budget) return candidate
    }
    return properties
}

export function eventProperties(name: string, data: Properties): Properties {
    const room = name === 'room_session' || name === 'room_progress'
    if (!room && (Object.keys(data).length <= 1 || name === 'track_load_error')) return data

    const { result, cause, ice, ...metrics } = data
    const properties: Properties = typeof ice === 'string' ? roomProperties(metrics, ice)
        : name === 'room_entry' ? entryProperties(metrics) : summaryProperties(metrics, room)
    if (result !== undefined) properties.result = result
    if (cause !== undefined) properties.cause = cause
    return properties
}

export function relayReports(totals: ReadonlyMap<string, Counters>): Properties[] {
    if (!totals.size) return []
    const relays = JSON.stringify(Object.fromEntries(totals))
    if (relays.length <= maxLength) return [{ relays }]
    return Array.from(totals, ([relay, counters]) => ({ relay, ...counters }))
}
