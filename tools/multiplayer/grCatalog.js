import { validBotRoster } from './grRoomBots.js'
import { allowsBotVehicle, botTracks } from '../../src/multiplayer/botLine'
import { selectedVehicle, vehicles } from '../../src/vehicle/catalog'
import { allowsVehicle } from '../../src/world/tracks/access'
import { catalogTrack, networkPhysics, roomCapacity } from '../../src/multiplayer/availability'
import { findRoom, refreshSeconds, roomProtocol, roomTag, signListing, ttlSeconds, validRoomLimit, validRoomName } from './directory.js'
import { pairRoute, publicRelays } from './grChannelSignal'
import { nowSeconds, openSignalPeer, readListings } from './nostr.js'

const minimumRefreshMs = 5000

const unavailable = {
    closed: 'Комната закрыта',
    full: 'Комната заполнена',
    conflict: 'Спорная смена хоста',
    expired: 'Объявление устарело',
    stale: 'Реле вернуло старое объявление. Повторите поиск',
    incompatible: 'Версии игры или трассы не совпадают',
    empty: 'Комната больше не найдена',
}

function validRoomVehicle(track, vehicleId, botRoster) {
    if (botRoster) return allowsBotVehicle(track, vehicleId)
    return vehicles.some(vehicle => vehicle.id === vehicleId) && allowsVehicle(track, vehicleId)
}

export function driveSettings({ name, limit, track, vehicleId, botRoster }) {
    const entry = catalogTrack(track)
    if (!entry || botRoster && !botTracks.includes(track)) throw new Error('Трасса недоступна')
    if (vehicleId !== selectedVehicle.id || !validRoomVehicle(track, vehicleId, botRoster)) {
        throw new Error('Выбранный автомобиль не подходит для этой комнаты')
    }
    if (!validBotRoster(botRoster, limit)) throw new Error('Недопустимый состав ботов для комнаты')
    const capacity = roomCapacity(track)
    if (!validRoomLimit(limit) || limit > capacity) throw new Error(`Выберите от 2 до ${capacity} мест`)
    if (!validRoomName(name)) throw new Error('Укажите название комнаты от 1 до 40 символов')
    return {
        name, limit, track, vehicleId, botRoster, configuration: entry.configuration, trackVersion: entry.trackVersion,
        physics: networkPhysics, protocol: roomProtocol,
    }
}

function compatible(data) {
    const track = catalogTrack(data.track)
    return track && data.limit <= roomCapacity(data.track) && (!data.botRoster || botTracks.includes(data.track))
        && validRoomVehicle(data.track, data.vehicleId, data.botRoster)
        && data.configuration === track.configuration && data.trackVersion === track.trackVersion
        && data.physics === networkPhysics
}

export function relayReporter(observer, signal) {
    if (!observer) return
    return ({ url, operation, result, ms }, comparison) => {
        if (signal?.aborted || operation === 'disconnect') return
        const relay = Object.keys(publicRelays).find(name => publicRelays[name] === url)
        if (!relay) return
        try {
            observer({ relay, operation: operation === 'listing' ? 'publish' : operation, result, ms, ...comparison })
        } catch {
            // Ошибка наблюдателя не должна менять результат обращения к реле.
        }
    }
}

export async function listRooms(observer) {
    const report = relayReporter(observer)
    const responses = []
    const onRelay = report && (sample => {
        if (sample.ok) responses.push({ sample, missingListings: 0 })
        else report(sample)
    })
    const events = await readListings(pairRoute().relay, undefined, onRelay, roomTag)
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
        for (const response of responses) {
            if (!response.sample.eventIds.has(room.eventId)) response.missingListings++
        }
        const { name, track, vehicleId, limit, slots, host, generation, botRoster, botCount } = room.data
        const { updated, expires, authors } = room
        listings.push({ id, name, track, vehicleId, limit, slots, host, generation, botRoster, botCount, updated, expires, authors })
    }
    for (const { sample, missingListings } of responses) {
        report(sample, responses.length === 2 ? { comparedListings: listings.length, missingListings } : undefined)
    }
    return listings.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

export async function lookupRoom(listing, onRelay) {
    const records = await readListings(pairRoute().relay, listing.id, onRelay)
    const { room, status } = findRoom(records, listing.id, nowSeconds(), listing, true)
    if (status !== 'open') throw new Error(unavailable[status])
    if (room.data.vehicleId !== listing.vehicleId) throw new Error('В комнате изменился автомобиль. Повторите поиск')
    if (!compatible(room.data) || room.data.track !== listing.track || room.data.limit !== listing.limit
        || room.data.name !== listing.name || room.data.botRoster?.join() !== listing.botRoster?.join()) {
        throw new Error(unavailable.incompatible)
    }
    return room
}

export async function openCatalog(signal, receive, status, refresh, onRelay) {
    const { relay } = pairRoute()
    let peer, retry, heartbeat, pendingRefresh
    let nextRefreshAt = 0
    let updated = 0
    const lifetime = new AbortController()

    function stopRefresh() {
        clearInterval(heartbeat)
        clearTimeout(pendingRefresh)
        nextRefreshAt = 0
    }

    function close() {
        lifetime.abort()
        clearTimeout(retry)
        stopRefresh()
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
            identity, onRoom: receive, signal: lifetime.signal, onDisconnect: reconnect, onRelay,
        })
    }

    async function publish(room, slots, operation = 'publish') {
        const closing = operation === 'close'
        const now = nowSeconds()
        clearTimeout(pendingRefresh)
        if (!closing) {
            const delay = Math.max(nextRefreshAt - performance.now(), updated >= now + 4 ? 1000 : 0)
            if (delay > 0) {
                pendingRefresh = setTimeout(refresh, Math.ceil(delay))
                return
            }
            nextRefreshAt = performance.now() + minimumRefreshMs
            clearInterval(heartbeat)
            heartbeat = setInterval(refresh, refreshSeconds * 1000)
        }

        updated = Math.max(updated + 1, now)
        const event = signListing({
            ...room, host: peer.identity, drive: { ...room.drive, host: room.host, slots, botCount: closing ? 0 : room.drive.botCount },
        }, updated, room.reserves, slots.length)
        if (closing) await peer.publishBeforeClose(event)
        else await peer.publish(event, operation)
        return event.created_at + ttlSeconds
    }

    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    peer = await connect()
    signal.removeEventListener('abort', close)
    return {
        identity: peer.identity, publish, stopRefresh, close,
        send: (recipient, roomId, attempt, room) => peer.send(recipient, { roomId, attempt, room }),
    }
}
