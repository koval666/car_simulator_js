import { isPaintId, paints, validNickname, type DriverProfile } from '../profile'
import { readObject, trySaveJson } from './preferences'

const key = 'driver.v1'

function loadDriver(): DriverProfile {
    const saved = readObject(key)
    const nickname = validNickname(saved.nickname) ? saved.nickname : ''
    if (isPaintId(saved.color)) return { nickname, color: saved.color }

    const colors = Object.keys(paints).filter(isPaintId)
    const profile = { nickname, color: colors[Math.floor(Math.random() * colors.length)] }
    trySaveJson(key, profile)
    return profile
}

export let driverProfile = loadDriver()
const listeners = new Set<(profile: DriverProfile) => void>()

export function onDriverChange(listener: (profile: DriverProfile) => void) {
    listeners.add(listener)
    listener(driverProfile)
}

export function refreshDriver() {
    const saved = readObject(key)
    if (validNickname(saved.nickname) && isPaintId(saved.color)) {
        updateDriver({ nickname: saved.nickname, color: saved.color })
    }
}

export function saveDriver(profile: DriverProfile) {
    trySaveJson(key, profile)
    updateDriver(profile)
}

function updateDriver(profile: DriverProfile) {
    if (driverProfile.nickname === profile.nickname && driverProfile.color === profile.color) return
    driverProfile = profile
    for (const listener of listeners) listener(profile)
}
