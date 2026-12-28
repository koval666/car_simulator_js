import catalog from './tracks.json'

const restrictedSlugs = new Map<string, string>()
const restrictions = new Map<string, readonly string[]>()
for (const { configurations } of catalog) {
    for (const entry of configurations) {
        if ('allowedVehicles' in entry && entry.allowedVehicles) {
            restrictedSlugs.set(entry.id, entry.slug)
            restrictions.set(entry.slug, entry.allowedVehicles)
        }
    }
}

export function restrictedTrackSlug(id: string) {
    return restrictedSlugs.get(id)
}

export function allowsVehicle(slug: string, vehicleId: string) {
    return restrictions.get(slug)?.includes(vehicleId) ?? true
}
