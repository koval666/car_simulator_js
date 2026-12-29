import catalog from './tracks.json'
import { vehicleGroups } from '../../vehicle/catalog'

const restrictedSlugs = new Map<string, string>()
const restrictions = new Map<string, ReadonlySet<string>>()
for (const { configurations } of catalog) {
    for (const entry of configurations) {
        if ('allowedGroup' in entry && entry.allowedGroup) {
            restrictedSlugs.set(entry.id, entry.slug)
            restrictions.set(entry.slug, vehicleGroups.get(entry.allowedGroup)!)
        }
    }
}

export function restrictedTrackSlug(id: string) {
    return restrictedSlugs.get(id)
}

export function allowsVehicle(slug: string, vehicleId: string) {
    return restrictions.get(slug)?.has(vehicleId) ?? true
}
