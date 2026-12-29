type Properties = Record<string, string | number>
type Counters = Record<string, number>

const maxLength = 500

export function eventProperties(name: string, data: Properties): Properties {
    if (Object.keys(data).length <= 1 || name === 'track_load_error') return data

    const { result, cause, ...metrics } = data
    const summary = JSON.stringify(metrics)
    if (summary.length > maxLength) return data

    const properties: Properties = { summary }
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
