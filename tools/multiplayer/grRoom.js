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
    const info = {
        id, name: drive.name, track: drive.track, limit: room.limit, host: room.host,
        slots: previous?.data.slots ?? [0], expires: previous?.expires ?? 0,
    }

    function startTiming() {
        return createTrackDay(room, slot, channels,
            peer => peer === slot ? driverProfile : channels.get(peer)?.opponentProfile,
            () => receive?.({ type: 'lapInterrupted' }))
    }

    let trackDay = previous ? undefined : startTiming()

    function status(text) {
        warning = text
        notify?.(text)
    }

    function dispatch(peer) {
        const offset = links.get(peer)?.offset
        receive?.({ type: 'groupLink', peer, connected: offset !== undefined, offsetMs: offset ?? 0, host: room.host })
    }

    function attach() {
        for (const peer of seats) {
            if (peer !== slot) dispatch(peer)
        }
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
        info.slots = seats.filter(peer => peer === slot || links.get(peer)?.offset !== undefined)
        for (const channel of channels.values()) channel.sendRoom({ type: 'roster', slots: info.slots })
        return refresh()
    }

    function disconnect(link, reason) {
        if (links.get(link.peer) !== link) return
        clearTimeout(link.timer)
        links.delete(link.peer)
        channels.delete(link.peer)
        link.channel.close()
        dispatch(link.peer)
        if (closing) return
        if (link.offset !== undefined) trackDay.depart(link.peer)
        if (!established) entry?.reject(new Error(reason))
        else if (link.peer === room.host) status('Связь с хостом прервана')
        else if (slot === room.host && link.offset !== undefined) void roster()
    }

    function finishEntry() {
        if (established || !info.slots.includes(slot)) return
        if (info.slots.every(peer => peer === slot || links.get(peer)?.offset !== undefined)) entry?.resolve()
    }

    function ready(link, offset) {
        if (closing || links.get(link.peer) !== link) return
        clearTimeout(link.timer)
        link.offset = offset
        channels.set(link.peer, link.channel)
        trackDay.sync(link.peer)
        dispatch(link.peer)
        if (slot !== room.host) {
            finishEntry()
            return
        }

        for (const other of links.values()) {
            if (other === link || other.offset === undefined) continue
            const ticket = crypto.randomUUID()
            other.channel.sendRoom({ type: 'connect', peer: link.peer, key: link.key, ticket })
            link.channel.sendRoom({ type: 'connect', peer: other.peer, key: other.key, ticket })
        }
        void roster()
    }

    function connect(peer, key, ticket) {
        if (links.has(peer)) disconnect(links.get(peer), 'Заезд участника завершён')
        const link = { peer, key }
        links.set(peer, link)
        const endpoint = firstEndpoint
        firstEndpoint = undefined
        link.channel = startGroupChannel({
            slot, peer, room: ticket, track: drive.track, endpoint,
            onStatus() {},
            onReady: offset => ready(link, offset),
            onClock: offset => {
                link.offset = offset
                trackDay.followClock(peer, offset)
                dispatch(peer)
            },
            onRoom: message => control(link, message),
            onProfile: profile => trackDay.updateProfile(peer, profile),
            onEvent: event => {
                if (event.type !== 'transfer') receive?.({ type: 'groupEvent', event })
            },
            onSnapshot: snapshot => receive?.({ type: 'groupSnapshot', snapshot }),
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

    function control(link, message) {
        if (!message || links.get(link.peer) !== link) return
        if (closing) {
            if (message.type === 'accepted') transferReply?.(link)
            return
        }
        if (message.type === 'trackDay') {
            if (link.offset !== undefined) trackDay.receive(link.peer, message, link.offset)
            return
        }
        if (link.peer !== room.host) return
        if (message.type === 'roster') {
            const { slots } = message
            if (!Array.isArray(slots) || slots.length > room.limit || !slots.includes(slot)
                || !slots.includes(room.host) || new Set(slots).size !== slots.length
                || !slots.every(peer => seats.includes(peer))) return
            info.slots = slots
            for (const other of links.values()) {
                if (!slots.includes(other.peer)) disconnect(other, 'Участник вышел')
            }
            finishEntry()
        } else if (message.type === 'connect') {
            const { peer, key, ticket } = message
            if (seats.includes(peer) && peer !== slot && peer !== room.host
                && keyPattern.test(key) && ticketPattern.test(ticket)) connect(peer, key, ticket)
        } else if (message.type === 'handover') {
            void acceptHost(link, message).catch(() => status('Не удалось принять комнату'))
        }
    }

    async function acceptHost(former, { proof, successor }) {
        if (!seats.includes(successor) || successor === room.host) return
        const key = successor === slot ? identity.publicKey : links.get(successor)?.key
        if (!key || readSuccessor(proof, former.key, id, room.chain.length + 1) !== key) return
        room.chain.push(proof)
        info.host = room.host = successor
        info.slots = info.slots.filter(peer => peer !== former.peer)
        channels.delete(former.peer)
        former.offset = undefined
        trackDay.transfer(former.peer)
        attach()
        if (successor === slot) {
            await roster()
            former.channel.sendRoom({ type: 'accepted' })
        }
    }

    function handover(successor) {
        const transferred = transferRoom({ id, host: identity, chain: room.chain },
            { publicKey: successor.key }, nowSeconds())
        const proof = transferred.chain.at(-1)
        const confirmed = new Promise(resolve => {
            const timer = setTimeout(resolve, 3000)
            transferReply = link => {
                if (link !== successor) return
                clearTimeout(timer)
                resolve()
            }
        })
        for (const channel of channels.values()) {
            channel.sendRoom({ type: 'handover', successor: successor.peer, proof })
        }
        return confirmed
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
        const successor = seats.map(peer => links.get(peer)).find(link => link?.offset !== undefined)
        if (successor) await handover(successor)
        else await catalog.publish(room, [], true)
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
        attach, close,
        send(message) {
            for (const channel of channels.values()) {
                if (message.type === 'groupEvent') channel.sendEvent(message.event)
                else channel.sendSnapshot(message.snapshot)
            }
        },
        setDriverProfile(profile) {
            driverProfile = profile
            trackDay.updateProfile(slot, profile)
            for (const link of links.values()) link.channel.setDriverProfile(profile)
        },
        opponentProfile(peer) {
            return channels.get(peer)?.opponentProfile
        },
        stats: () => groupStats(room.host, channels.size, channels.values()),
    }
}
