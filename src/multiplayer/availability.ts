import type { PairTrack } from './types'

const invitation = /^#gr86-v2\/(kazan|bridge)\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/

export function canStartPair() {
    if (!import.meta.env.DEV) return false

    const local = import.meta.env.VITE_MULTIPLAYER_RELAY
    if (location.hostname === '127.0.0.1' && /^ws:\/\/127\.0\.0\.1:\d+$/.test(local)) return true

    return location.protocol === 'https:'
        && import.meta.env.VITE_PHONE_RELAY === `wss://${location.host}/__multiplayer/relay`
}

export const canStartRooms = canStartPair

export function createPairInvitation(track: PairTrack) {
    const room = crypto.randomUUID()
    const url = new URL(location.pathname, location.origin)
    url.hash = 'gr86-v2/' + track + '/' + room
    return { room, url: url.href }
}

export function invitedPair(): { room: string, track: PairTrack } | undefined {
    const match = canStartPair() && invitation.exec(location.hash)
    if (!match) return undefined
    return { track: match[1] as PairTrack, room: match[2] }
}

export function createGroupInvitation(track: PairTrack) {
    const room = crypto.randomUUID()
    function address(slot: 1 | 2) {
        const url = new URL(location.pathname, location.origin)
        url.hash = 'gr86-group-v2/' + slot + '/' + track + '/' + room
        return url.href
    }

    const urls: [string, string] = [address(1), address(2)]
    return { room, urls }
}

export function invitedGroup(): { room: string, track: PairTrack, slot: 1 | 2 } | undefined {
    const match = canStartPair() && /^#gr86-group-v2\/([12])\/(kazan|bridge)\/([a-f0-9-]{36})$/.exec(location.hash)
    if (!match) return undefined
    return { slot: match[1] === '1' ? 1 : 2, track: match[2] as PairTrack, room: match[3] }
}
