import { findRoom, refreshSeconds, roomTag, signListing, ttlSeconds, validRoomName } from './directory.js'
import { pairRoute } from './grChannelSignal'
import { nowSeconds, openSignalPeer, readListings } from './nostr.js'

const unavailable = {
    closed: 'Комната закрыта',
    full: 'Комната заполнена',
    conflict: 'Спорная смена хоста',
    expired: 'Объявление устарело',
    stale: 'Реле вернуло старое объявление. Повторите поиск',
    incompatible: 'Версии игры или трассы не совпадают',
    empty: 'Комната больше не найдена',
}

function version(track) {
    return track === 'kazan' ? import.meta.env.VITE_KAZAN_VERSION : 'bridge-1'
}

export function driveSettings({ name, limit, track }) {
    const trackVersion = version(track)
    if (!['kazan', 'bridge'].includes(track) || !trackVersion) throw new Error('Трасса недоступна')
    if (![2, 3].includes(limit)) throw new Error('Выберите два или три места')
    if (!validRoomName(name)) throw new Error('Укажите название комнаты от 1 до 40 символов')
    return {
        name, limit, track, trackVersion, configuration: track === 'kazan' ? 'kazan-race' : 'bridge',
        physics: import.meta.env.VITE_GAME_VERSION, protocol: 2, car: 'GR86',
    }
}

function compatible(data) {
    return data.trackVersion === version(data.track) && data.physics === import.meta.env.VITE_GAME_VERSION
}

export async function listRooms() {
    const events = await readListings(pairRoute().relay, undefined, undefined, roomTag)
    const groups = new Map()
    for (const event of events) {
        const id = event.tags[0]?.[1]
        if (!groups.has(id)) groups.set(id, [])
        groups.get(id).push(event)
    }

    const now = nowSeconds()
    const listings = []
    for (const [id, records] of groups) {
        const { room } = findRoom(records, id, now, undefined, true)
        if (!room || !compatible(room.data)) continue
        const { name, track, limit, slots, host, generation } = room.data
        const { updated, expires, authors } = room
        listings.push({ id, name, track, limit, slots, host, generation, updated, expires, authors })
    }
    return listings.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

export async function lookupRoom(listing) {
    const records = await readListings(pairRoute().relay, listing.id)
    const { room, status } = findRoom(records, listing.id, nowSeconds(), listing, true)
    if (status !== 'open') throw new Error(unavailable[status])
    if (!compatible(room.data) || room.data.track !== listing.track || room.data.limit !== listing.limit
        || room.data.name !== listing.name) throw new Error(unavailable.incompatible)
    return room
}

export async function openCatalog(signal, receive, status, refresh) {
    const { relay } = pairRoute()
    let peer, retry, heartbeat
    let updated = 0
    const lifetime = new AbortController()

    function close() {
        lifetime.abort()
        clearTimeout(retry)
        clearInterval(heartbeat)
        signal.removeEventListener('abort', close)
    }

    function reconnect() {
        if (lifetime.signal.aborted) return
        status('Каталог временно недоступен')
        clearTimeout(retry)
        retry = setTimeout(async () => {
            try {
                peer = await connect(peer.identity)
                status('')
                refresh()
            } catch {
                reconnect()
            }
        }, 3000)
    }

    function connect(identity) {
        return openSignalPeer(relay, () => {}, {
            identity, onRoom: receive, signal: lifetime.signal, onDisconnect: reconnect,
        })
    }

    async function publish(room, slots, closing = false) {
        const now = nowSeconds()
        if (updated >= now + 5) throw new Error('Слишком частое обновление комнаты')
        updated = Math.max(updated + 1, now)
        const event = signListing({
            ...room, host: peer.identity, drive: { ...room.drive, host: room.host, slots },
        }, updated, [], slots.length)
        if (closing) await peer.publishBeforeClose(event)
        else await peer.publish(event)
        return updated + ttlSeconds
    }

    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    peer = await connect()
    signal.removeEventListener('abort', close)
    heartbeat = setInterval(refresh, refreshSeconds * 1000)
    return {
        identity: peer.identity, publish, close,
        send: (recipient, roomId, attempt, room) => peer.send(recipient, { roomId, attempt, room }),
    }
}
