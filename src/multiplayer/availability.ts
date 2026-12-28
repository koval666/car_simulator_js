import { catalogHash, selectedVehicle } from '../vehicle/catalog'
import { allowsVehicle } from '../world/tracks/access'
import { maxRoomSize } from './groupTypes'
import type { PairTrack } from './types'

const invitation = /^#drive-v3\/([a-z0-9-]+)\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
export const networkPhysics = [import.meta.env.VITE_GAME_VERSION, catalogHash].join('.')

type NetworkTrack = { configuration: string, trackVersion: string, pitCount?: number }
const versions: Record<string, NetworkTrack> = import.meta.env.VITE_ROOM_TRACKS

export function catalogTrack(slug: string) {
    if (Object.hasOwn(versions, slug)) return versions[slug]
}

export function networkTrack(slug: string) {
    if (allowsVehicle(slug, selectedVehicle.id)) return catalogTrack(slug)
}

export function roomCapacity(slug: string) {
    const track = catalogTrack(slug)
    return track ? Math.min(track.pitCount ?? maxRoomSize, maxRoomSize) : 0
}

function requireNetworkTrack(slug: string) {
    const track = networkTrack(slug)
    if (!track) throw new Error('Трасса для заезда недоступна')
    return track
}

export function driveRoute(slug: string, room: string) {
    const track = requireNetworkTrack(slug)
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
    requireNetworkTrack(track)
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
    requireNetworkTrack(track)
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
