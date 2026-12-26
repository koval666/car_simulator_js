import { isPaintId, validNickname } from '../../src/profile'
import { RoomFeed } from './grRoomFeed.js'
import { reserveCount, RoomRoutes } from './grRoomRoutes.js'
import { groupStats } from '../../src/multiplayer/groupSession'
import { readSuccessor, transferRoom } from './directory.js'
import { driveSettings, lookupRoom, openCatalog } from './grCatalog.js'
import { startGroupChannel } from './grGroupPacket'
import { nowSeconds } from './nostr.js'
import { createEndpoint } from './rtcLink.js'
import { createTrackDay } from './grTrackDay.js'

export { listRooms } from './grCatalog.js'

const linkTimeout = 30000
const ticketPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const keyPattern = /^[0-9a-f]{64}$/

function waitForEntry(signal) {
    let resolve, reject
    const promise = new Promise((accept, fail) => {
        resolve = accept
        reject = fail
    })
    const timer = setTimeout(() => reject(new Error('Хост или участник не ответил за 30 секунд')), linkTimeout)
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    return {
        resolve, reject, promise: promise.finally(() => {
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
        }),
    }
}

export async function openRoom(settings, signal, listing) {
    const drive = driveSettings(settings)
    const previous = listing && await lookupRoom(listing)
    const seats = Array.from({ length: drive.limit }, (_, i) => i)
    const links = new Map()
    const channels = new Map()
    const attempts = new Map()
    const profiles = new Map()
    const routes = new RoomRoutes()
    const feed = new RoomFeed(drive.limit)
    let occupants = seats.map(() => 0)
    let reserves = []
    const attempt = crypto.randomUUID()
    let receive, notify, entry, transferReply, closing
    let driverProfile
    let firstEndpoint
    let established = !previous
    let warning = ''
    let slot = previous ? undefined : 0
    const catalog = await openCatalog(signal, invitation, status, refresh)
    const identity = catalog.identity
    const id = listing?.id ?? identity.publicKey
    const room = {
        id, drive, limit: drive.limit, chain: previous?.data.chain ?? [], host: previous?.data.host ?? 0,
    }
    if (!previous) occupants[slot] = newOccupant()
    const info = {
        id, name: drive.name, track: drive.track, limit: room.limit, host: room.host,
        slots: previous?.data.slots ?? [0], expires: previous?.expires ?? 0,
    }

    function startTiming() {
        return createTrackDay(room, slot, channels,
            peer => profiles.get(peer),
            () => receive?.({ type: 'lapInterrupted' }))
    }

    let trackDay = previous ? undefined : startTiming()

    function status(text) {
        warning = text
        notify?.(text)
    }

    function newOccupant() {
        return crypto.getRandomValues(new Uint32Array(1))[0] || 1
    }

    function dispatch(peer, connected) {
        receive?.({ type: 'groupLink', peer, connected, offsetMs: 0, host: room.host })
    }

    function attach() {
        const online = !closing && (slot === room.host || channels.has(room.host))
        for (const peer of seats) {
            if (peer !== slot) dispatch(peer, online && !!occupants[peer])
        }
    }

    function forget(peer) {
        occupants[peer] = 0
        profiles.delete(peer)
        feed.forget(peer)
        dispatch(peer, false)
    }

    async function refresh() {
        if (closing || slot !== room.host) return
        try {
            info.expires = await catalog.publish(room, info.slots)
            status('')
        } catch {
            status('Не удалось обновить объявление')
        }
    }

    function roster() {
        info.slots = seats.filter(peer => occupants[peer])
        routes.update(room.host, info.slots)
        reserves = routes.reserves
        room.reserves = reserves.map(peer => links.get(peer).key)
        const message = { type: 'roster', slots: info.slots, reserves, occupants }
        for (const channel of channels.values()) channel.sendRoom(message)
        routes.connect(links)
        return refresh()
    }

    function report(link, connected) {
        channels.get(room.host)?.sendRoom({ type: 'route', peer: link.peer, ticket: link.ticket, connected })
    }

    function disconnect(link, reason) {
        if (links.get(link.peer) !== link) return
        clearTimeout(link.timer)
        links.delete(link.peer)
        channels.delete(link.peer)
        link.channel.close()
        if (closing) return
        if (slot === room.host) {
            if (link.offset === undefined) return
            forget(link.peer)
            trackDay.depart(link.peer)
            void roster()
        } else if (link.peer === room.host) {
            if (!established) entry?.reject(new Error(reason))
            else {
                trackDay.depart(link.peer)
                attach()
                status('Связь с хостом прервана')
            }
        } else if (occupants[link.peer]) {
            report(link, false)
        }
    }

    function ready(link, offset) {
        if (closing || links.get(link.peer) !== link) return
        clearTimeout(link.timer)
        link.offset = offset
        channels.set(link.peer, link.channel)
        if (slot !== room.host) {
            if (link.peer !== room.host) report(link, true)
            return
        }

        occupants[link.peer] = newOccupant()
        dispatch(link.peer, true)
        trackDay.sync(link.peer)
        void roster()
        for (const [peer, profile] of profiles) {
            if (peer !== slot) link.channel.sendRoom({ type: 'driver', peer, profile })
        }
    }

    function updateProfile(peer, profile) {
        profiles.set(peer, profile)
        trackDay.updateProfile(peer, profile)
        if (slot !== room.host || peer === slot) return
        for (const [other, channel] of channels) {
            if (other !== peer) channel.sendRoom({ type: 'driver', peer, profile })
        }
    }

    function fromOwner(link, state) {
        return !closing && link.offset !== undefined && state.slot !== slot
            && (link.peer === state.slot || link.peer === room.host)
            && occupants[state.slot] && state.occupant === occupants[state.slot] && state.epoch === room.chain.length
    }

    function snapshotFrom(link, snapshot) {
        if (!fromOwner(link, snapshot) || snapshot.host !== room.host) return
        if (!!snapshot.forwarded !== (link.peer !== snapshot.slot)) return
        if (link.peer !== room.host && snapshot.hz !== 60) return
        snapshot.time -= link.offset
        if (feed.accept(snapshot)) receive?.({ type: 'groupSnapshot', snapshot })
    }

    function eventFrom(link, event) {
        if (!fromOwner(link, event)) return
        if (event.type === 'impact') {
            if (link.peer !== room.host || event.slot !== room.host || event.recipient !== slot) return
            event.time -= link.offset
        } else if (event.type === 'stop') {
            feed.stop(event.slot, event.generation)
            if (slot === room.host) {
                for (const [peer, channel] of channels) {
                    if (peer !== event.slot) channel.sendEvent(event)
                }
            }
        } else return
        receive?.({ type: 'groupEvent', event })
    }

    function send(message) {
        if (closing || !occupants[slot]) return
        const epoch = room.chain.length
        const occupant = occupants[slot]
        if (message.type === 'groupEvent') {
            const event = { ...message.event, epoch, occupant }
            if (event.type === 'impact' && slot === room.host) channels.get(event.recipient)?.sendEvent(event)
            else if (event.type === 'stop') channels.get(room.host)?.sendEvent(event)
            return
        }

        if (message.snapshot.host !== room.host) return
        const snapshot = { ...message.snapshot, epoch, occupant, hz: 60 }
        if (slot === room.host) feed.publish(snapshot, channels, reserves, routes.connected)
        else {
            channels.get(room.host)?.sendSnapshot(snapshot)
            for (const peer of reserves) channels.get(peer)?.sendSnapshot(snapshot)
        }
    }

    function connect(peer, key, ticket) {
        if (links.has(peer)) disconnect(links.get(peer), 'Заезд участника завершён')
        const link = { peer, key, ticket }
        links.set(peer, link)
        const endpoint = firstEndpoint
        firstEndpoint = undefined
        link.channel = startGroupChannel({
            slot, peer, room: ticket, track: drive.track, endpoint, relay: true, limit: room.limit,
            onStatus() {},
            onReady: offset => ready(link, offset),
            onClock: offset => {
                link.offset = offset
                trackDay.followClock(peer, offset)
                if (slot === room.host) routes.connect(links)
            },
            onRoom: message => control(link, message),
            onProfile: profile => {
                if (slot === room.host || peer === room.host) updateProfile(peer, profile)
            },
            onEvent: event => eventFrom(link, event),
            onSnapshot: snapshot => snapshotFrom(link, snapshot),
            onClose: reason => disconnect(link, reason),
        })
        if (driverProfile) link.channel.setDriverProfile(driverProfile)
        link.timer = setTimeout(() => disconnect(link, 'Участник не ответил'), linkTimeout)
        return link
    }

    function invitation(sender, envelope, message) {
        if (closing || envelope.roomId !== id || !message) return
        if (slot === room.host && message.type === 'enter') {
            if (message.generation !== room.chain.length || message.physics !== drive.physics
                || message.trackVersion !== drive.trackVersion) return
            const now = nowSeconds()
            for (const [token, expiry] of attempts) {
                if (expiry <= now) attempts.delete(token)
            }
            if (attempts.size >= 64 || attempts.has(envelope.attempt)) return
            attempts.set(envelope.attempt, now + 30)
            if ([...links.values()].some(link => link.key === sender)) return
            const peer = seats.find(seat => seat !== slot && !links.has(seat))
            if (peer === undefined) {
                catalog.send(sender, id, envelope.attempt, { type: 'full' }).catch(() => {})
                return
            }
            const ticket = crypto.randomUUID()
            const link = connect(peer, sender, ticket)
            catalog.send(sender, id, envelope.attempt, { type: 'seat', slot: peer, ticket })
                .catch(() => disconnect(link, 'Не удалось выдать место'))
            return
        }

        if (!entry || slot !== undefined || sender !== previous.host || envelope.attempt !== attempt) return
        if (message.type === 'full') entry.reject(new Error('Комната заполнена'))
        if (message.type !== 'seat' || !seats.includes(message.slot) || message.slot === room.host
            || !ticketPattern.test(message.ticket)) return
        slot = message.slot
        trackDay = startTiming()
        connect(room.host, sender, message.ticket)
    }

    function acceptRoster({ slots, occupants: next, reserves: backups }) {
        if (!Array.isArray(slots) || slots.length > room.limit || !slots.includes(slot)
            || !slots.includes(room.host) || new Set(slots).size !== slots.length
            || !slots.every(peer => seats.includes(peer))
            || !Array.isArray(next) || next.length !== room.limit
            || !next.every((value, i) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff
                && !!value === slots.includes(i))
            || !Array.isArray(backups) || backups.length > reserveCount(slots.length)
            || !backups.every(peer => slots.includes(peer) && peer !== room.host)
            || new Set(backups).size !== backups.length) return

        info.slots = slots
        reserves = backups
        for (const peer of seats) {
            if (occupants[peer] && occupants[peer] !== next[peer]) forget(peer)
        }
        occupants = next
        for (const link of links.values()) {
            if (link.peer === room.host) continue
            if (!slots.includes(link.peer) || !reserves.includes(slot) && !reserves.includes(link.peer)) {
                disconnect(link, 'Изменился состав комнаты')
            }
        }
        attach()
        if (!established && channels.has(room.host)) entry.resolve()
    }

    function connectReserve({ peer, key, ticket, replace }) {
        if (!info.slots.includes(peer) || peer === slot || peer === room.host
            || !reserves.includes(slot) && !reserves.includes(peer)
            || !keyPattern.test(key) || !ticketPattern.test(ticket)) return
        const link = links.get(peer)
        if (!replace && link?.key === key && link.offset !== undefined) {
            link.ticket = ticket
            report(link, true)
        } else {
            connect(peer, key, ticket)
        }
    }

    function control(link, message) {
        if (!message || links.get(link.peer) !== link) return
        if (closing && message.type === 'accepted') {
            transferReply?.(link)
            return
        }
        if (message.type === 'trackDay') {
            if (link.offset !== undefined && !closing) trackDay.receive(link.peer, message, link.offset)
            return
        }
        if (slot === room.host) {
            if (message.type === 'route') routes.report(link.peer, message)
            if (message.type === 'synced' && message.epoch === room.chain.length) link.synced = true
            return
        }
        if (link.peer !== room.host || closing) return
        if (message.type === 'roster') acceptRoster(message)
        else if (message.type === 'connect') connectReserve(message)
        else if (message.type === 'driver') {
            const { peer, profile } = message
            if (info.slots.includes(peer) && peer !== slot && peer !== room.host
                && validNickname(profile?.nickname) && isPaintId(profile.color)) profiles.set(peer, profile)
        } else if (message.type === 'handover') {
            void acceptHost(link, message).catch(() => status('Не удалось принять комнату'))
        }
    }

    async function acceptHost(former, { proof, successor }) {
        if (!reserves.includes(successor)) return
        const key = successor === slot ? identity.publicKey : channels.has(successor) && links.get(successor).key
        if (!key || readSuccessor(proof, former.key, id, room.chain.length + 1) !== key) return
        room.chain.push(proof)
        info.host = room.host = successor
        info.slots = info.slots.filter(peer => peer !== former.peer)
        reserves = reserves.filter(peer => peer !== successor)
        channels.delete(former.peer)
        former.offset = undefined
        forget(former.peer)
        trackDay.transfer(former.peer)
        attach()
        if (successor === slot) {
            routes.reserves = reserves
            for (const peer of channels.keys()) trackDay.sync(peer)
            await roster()
        }
        former.channel.sendRoom({ type: 'accepted' })
    }

    function transferTo(recipients, message, timeout) {
        if (!recipients.size) return
        return new Promise(resolve => {
            const timer = setTimeout(resolve, timeout)
            transferReply = link => {
                if (!recipients.delete(link.peer) || recipients.size) return
                clearTimeout(timer)
                resolve()
            }
            for (const peer of recipients) channels.get(peer)?.sendRoom(message)
        })
    }

    async function handover(successor) {
        const transferred = transferRoom({ id, host: identity, chain: room.chain },
            { publicKey: successor.key }, nowSeconds())
        const message = { type: 'handover', successor: successor.peer, proof: transferred.chain.at(-1) }
        const guests = new Set(channels.keys())
        guests.delete(successor.peer)
        await transferTo(guests, message, 1000)
        await transferTo(new Set([successor.peer]), message, 2000)
    }

    function dispose() {
        window.removeEventListener('pagehide', close)
        trackDay?.close()
        catalog.close()
        firstEndpoint?.events.close()
        firstEndpoint?.snapshots.close()
        firstEndpoint?.pc.close()
        firstEndpoint = undefined
        for (const link of links.values()) {
            clearTimeout(link.timer)
            link.channel.close()
        }
        links.clear()
        channels.clear()
        attach()
        receive = notify = undefined
    }

    async function leave() {
        if (slot !== room.host) return
        if (!channels.size) return catalog.publish(room, [], true)
        const deadline = performance.now() + 2000
        do {
            const successor = routes.successor(info.slots, room.host, links)
            if (successor) return handover(successor)
            await new Promise(resolve => setTimeout(resolve, 50))
        } while (performance.now() < deadline)
        throw new Error('Нет готового преемника')
    }

    function close() {
        closing ??= leave().catch(() => status('Не удалось подтвердить выход из комнаты')).finally(dispose)
        return closing
    }

    try {
        signal.throwIfAborted()
        if (previous) {
            entry = waitForEntry(signal)
            catalog.send(previous.host, id, attempt, {
                type: 'enter', generation: room.chain.length, physics: drive.physics, trackVersion: drive.trackVersion,
            }).catch(entry.reject)
            await entry.promise
            established = true
        } else {
            // В Chrome первый RTCPeerConnection может блокировать опрос управления дольше защитного порога.
            firstEndpoint = createEndpoint()
            info.expires = await catalog.publish(room, info.slots)
        }
        signal.throwIfAborted()
    } catch (error) {
        dispose()
        throw error
    }

    window.addEventListener('pagehide', close)
    return {
        room: info, trackDay,
        options: { slot, track: drive.track, room: id },
        bind(onInput, onStatus) {
            receive = onInput
            notify = onStatus
            notify(warning)
            attach()
        },
        attach, close, send,
        setDriverProfile(profile) {
            driverProfile = profile
            updateProfile(slot, profile)
            for (const link of links.values()) link.channel.setDriverProfile(profile)
        },
        opponentProfile(peer) {
            return profiles.get(peer)
        },
        stats: () => groupStats(room.host,
            slot === room.host || channels.has(room.host) ? info.slots.length - 1 : 0, channels.values()),
    }
}
