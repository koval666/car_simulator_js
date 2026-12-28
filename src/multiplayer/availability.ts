import { catalogHash } from '../vehicle/catalog'
import type { PairTrack } from './types'

const invitation = /^#drive-v3\/([a-z0-9-]+)\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
export const networkPhysics = [import.meta.env.VITE_GAME_VERSION, catalogHash].join('.')

const versions: Record<string, { configuration: string, trackVersion: string }> = import.meta.env.VITE_ROOM_TRACKS

export function networkTrack(slug: string) {
    return Object.hasOwn(versions, slug) ? versions[slug] : undefined
}

export function driveRoute(slug: string, room: string) {
    const track = networkTrack(slug)
    if (!track) throw new Error('Трасса для заезда недоступна')
    return [track.configuration, track.trackVersion, networkPhysics, room].join(':')
}

export function canStartPair() {
    if (import.meta.env.VITE_LOCAL_VEHICLE === '1' || !import.meta.env.DEV) return false

    const local = import.meta.env.VITE_MULTIPLAYER_RELAY
    if (location.hostname === '127.0.0.1' && /^ws:\/\/127\.0\.0\.1:\d+$/.test(local)) return true

    return location.protocol === 'https:'
        && import.meta.env.VITE_PHONE_RELAY === `wss://${location.host}/__multiplayer/relay`
}

export function canStartRooms() {
    if (import.meta.env.VITE_LOCAL_VEHICLE === '1') return false
    return import.meta.env.PROD ? window.isSecureContext : canStartPair()
}

export function createPairInvitation(track: PairTrack) {
    const room = crypto.randomUUID()
    const url = new URL(location.pathname, location.origin)
    url.hash = 'drive-v3/' + track + '/' + room
    return { room, url: url.href }
}

export function invitedPair(hash: string): { room: string, track: PairTrack } | undefined {
    const match = canStartPair() && invitation.exec(hash)
    if (!match || !networkTrack(match[1])) return undefined
    return { track: match[1], room: match[2] }
}

export function createGroupInvitation(track: PairTrack) {
    const room = crypto.randomUUID()
    function address(slot: 1 | 2) {
        const url = new URL(location.pathname, location.origin)
        url.hash = 'group-v5/' + slot + '/' + track + '/' + room
        return url.href
    }

    const urls: [string, string] = [address(1), address(2)]
    return { room, urls }
}

export function invitedGroup(hash: string): { room: string, track: PairTrack, slot: 1 | 2 } | undefined {
    const match = canStartPair() && /^#group-v5\/([12])\/([a-z0-9-]+)\/([a-f0-9-]{36})$/.exec(hash)
    if (!match || !networkTrack(match[2])) return undefined
    return { slot: match[1] === '1' ? 1 : 2, track: match[2], room: match[3] }
}
