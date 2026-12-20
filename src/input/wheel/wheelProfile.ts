import { readObject, trySaveJson, tryRemove } from '../../storage/preferences'
import { steeringLock } from '../../vehicle/coupe'

export const controls = ['steering', 'throttle', 'brake', 'clutch'] as const
export type Control = typeof controls[number]
export type Shift = 'up' | 'down'
export type ShiftBindings = Record<Shift, string>

const profileKey = 'car-simulator.axes.v1'

export function defaults() {
    return { source: '', start: -1, center: 0, end: 1, inverted: false, dead: 2, range: steeringLock * 2 }
}

export type Binding = ReturnType<typeof defaults>
export type Profile = Record<Control, Binding> & { shifts: ShiftBindings }

function loadProfile(): Partial<Profile> {
    const profile = readObject(profileKey)
    for (const control of controls) {
        const entry = profile[control]
        if (!entry || typeof entry !== 'object') return {}
        for (const [key, value] of Object.entries(defaults())) {
            if (typeof Reflect.get(entry, key) !== typeof value) return {}
        }
    }
    const shifts = profile.shifts
    if (!shifts || typeof shifts !== 'object' || !('up' in shifts) || !('down' in shifts) ||
        typeof shifts.up !== 'string' || typeof shifts.down !== 'string' || shifts.up === shifts.down) {
        delete profile.shifts
    }
    return profile as Partial<Profile>
}

export function restoreProfile(): Profile {
    const saved = loadProfile()
    return {
        steering: saved.steering ?? defaults(),
        throttle: saved.throttle ?? defaults(),
        brake: saved.brake ?? defaults(),
        clutch: saved.clutch ?? defaults(),
        shifts: saved.shifts ?? { up: '', down: '' }
    }
}

export function saveProfile(profile: Profile) {
    return trySaveJson(profileKey, profile)
}

export function removeProfile() {
    return tryRemove(profileKey)
}

export function profileSignature(value: Partial<Profile>) {
    if (!value.steering) return null
    const fields = Object.keys(defaults()) as (keyof Binding)[]
    return JSON.stringify([
        ...controls.map(control => fields.map(key => value[control]![key])),
        value.shifts?.up ?? '', value.shifts?.down ?? '',
    ])
}

export function savedSignature() {
    return profileSignature(loadProfile())
}
