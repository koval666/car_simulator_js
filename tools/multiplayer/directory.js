import { finalizeEvent, verifyEvent } from 'nostr-tools/pure'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

const game = 'yaGonka-Lab'
const handoverKind = 21376
const maximumClockLead = 5
const maximumTransfers = 32
const keyPattern = /^[a-f0-9]{64}$/
const compatibility = {
    protocol: 1,
    track: 'tsukuba',
    trackVersion: 'lab',
    physics: 'lab',
    car: 'GR86-lab'
}

export const signalKind = 21375
export const signalSeconds = 30
export const listingKind = 31376
export const pairTag = 'yagonka-lab-pair'
export const refreshSeconds = 15
export const ttlSeconds = 45

export function createCheckInvitation(checkId) {
    const secret = utf8ToBytes(checkId)

    function proof(message) {
        return bytesToHex(hmac(sha256, secret, utf8ToBytes(message)))
    }

    const tag = proof('yagonka-lab-check-v1')

    function sign(host, now) {
        return finalizeEvent({
            kind: listingKind,
            created_at: now,
            tags: [['d', tag], ['expiration', String(now + ttlSeconds)]],
            content: proof('host:' + host.publicKey)
        }, host.secretKey)
    }

    function accepts(event, now) {
        const expires = event.created_at + ttlSeconds
        return event.kind === listingKind && event.created_at <= now + maximumClockLead && expires > now
            && event.tags.length === 2 && event.tags[0][0] === 'd' && event.tags[0][1] === tag
            && event.tags[1][0] === 'expiration' && event.tags[1][1] === String(expires)
            && event.content === proof('host:' + event.pubkey) && verifyEvent(event)
    }

    function guestProof(host, guest, attempt) {
        return proof(`guest:${host}:${guest}:${attempt}`)
    }

    return { tag, sign, accepts, guestProof }
}

export function transferRoom(room, successor, now) {
    if (room.chain.length >= maximumTransfers) throw new Error('Достигнут предел передач комнаты')

    const proof = finalizeEvent({
        kind: handoverKind,
        created_at: now,
        tags: [],
        content: JSON.stringify([game, room.id, room.chain.length + 1, successor.publicKey])
    }, room.host.secretKey)

    return { id: room.id, host: successor, chain: [...room.chain, proof] }
}

export function signListing(room, now, reserves = [], occupancy = 1) {
    return finalizeEvent({
        kind: listingKind,
        created_at: now,
        tags: [['d', room.id], ['expiration', String(now + ttlSeconds)], ['t', room.limit === 2 ? pairTag : 'lab']],
        content: JSON.stringify({
            ...compatibility,
            game,
            name: 'Track Day',
            generation: room.chain.length,
            chain: room.chain,
            occupancy,
            limit: room.limit ?? 16,
            reserves
        })
    }, room.host.secretKey)
}

export function readSuccessor(proof, author, roomId, generation) {
    if (generation > maximumTransfers || proof?.kind !== handoverKind || proof.pubkey !== author
        || Object.keys(proof).length !== 7 || !Number.isSafeInteger(proof.created_at)
        || !Array.isArray(proof.tags) || proof.tags.length || typeof proof.content !== 'string'
        || proof.content.length > 192 || !verifyEvent(proof)) return

    const [app, id, step, next] = JSON.parse(proof.content)
    if (app === game && id === roomId && step === generation && typeof next === 'string'
        && keyPattern.test(next) && proof.content === JSON.stringify([app, id, step, next])) return next
}

function readListing(event, roomId, now) {
    if (typeof roomId !== 'string' || !keyPattern.test(roomId)
        || event.kind !== listingKind || !Number.isSafeInteger(event.created_at)
        || event.created_at > now + maximumClockLead || !verifyEvent(event)) return

    const expires = event.created_at + ttlSeconds
    if (event.tags[0]?.[0] !== 'd' || event.tags[0][1] !== roomId
        || event.tags[1]?.[0] !== 'expiration' || event.tags[1][1] !== String(expires)) return

    const data = JSON.parse(event.content)
    const { chain, generation, reserves, occupancy, limit } = data
    if (data.game !== game || data.name !== 'Track Day' || event.tags[2]?.[0] !== 't'
        || event.tags[2][1] !== (limit === 2 ? pairTag : 'lab')
        || !Array.isArray(chain) || chain.length !== generation || generation > maximumTransfers
        || !Array.isArray(reserves) || reserves.length > 2 || reserves.some(key => !keyPattern.test(key))
        || !Number.isInteger(occupancy) || occupancy < 0 || occupancy > limit || ![2, 16].includes(limit)) return

    const authors = [roomId]
    for (const [index, proof] of chain.entries()) {
        const next = readSuccessor(proof, authors[index], roomId, index + 1)
        if (!next) return
        authors.push(next)
    }

    if (authors[generation] !== event.pubkey) return
    return { data, authors, updated: event.created_at, expires, host: event.pubkey, eventId: event.id }
}

export function findRoom(events, roomId, now, previous) {
    const seen = new Set()
    const candidates = []
    for (const event of events) {
        if (!event || seen.has(event.id)) continue
        try {
            const candidate = readListing(event, roomId, now)
            if (!candidate) continue
            seen.add(event.id)
            candidates.push(candidate)
        } catch {
            continue
        }
    }

    if (!candidates.length) return { status: 'empty' }

    candidates.sort((a, b) => b.authors.length - a.authors.length || b.updated - a.updated
        || a.eventId.localeCompare(b.eventId))
    const latest = candidates[0]
    if (candidates.some(({ authors }) => authors.some((author, i) => author !== latest.authors[i]))) {
        return { status: 'conflict' }
    }

    if (previous) {
        if (latest.data.generation < previous.generation
            || latest.data.generation === previous.generation && latest.updated < previous.updated) {
            return { status: 'stale' }
        }
        if (previous.authors.some((author, i) => author !== latest.authors[i])) return { status: 'conflict' }
    }

    if (latest.expires <= now) return { status: 'expired' }
    if (!latest.data.occupancy) return { status: 'closed' }
    if (Object.entries(compatibility).some(([field, value]) => latest.data[field] !== value)) {
        return { status: 'incompatible' }
    }
    if (latest.data.occupancy === latest.data.limit) return { status: 'full' }

    return { status: 'open', room: latest }
}
