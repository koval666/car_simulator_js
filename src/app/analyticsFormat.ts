type Properties = Record<string, string | number>
type Counters = Record<string, number>

const maxLength = 500

export function eventProperties(name: string, data: Properties): Properties {
    if (Object.keys(data).length <= 1 || name === 'track_load_error') return data

    const { result, cause, ice, ...metrics } = data
    const combined = typeof ice === 'string' ? JSON.stringify({ ...metrics, ice0: ice }) : ''
    const includeIce = combined.length > 0 && combined.length <= maxLength
    const summary = includeIce ? combined : JSON.stringify(metrics)
    const properties: Properties = summary.length > maxLength ? metrics : { summary }
    if (!includeIce && typeof ice === 'string') {
        for (let offset = 0; offset < ice.length; offset += maxLength) {
            properties['ice' + offset / maxLength] = ice.slice(offset, offset + maxLength)
        }
    }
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
