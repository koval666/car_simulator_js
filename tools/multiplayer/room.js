import { describe } from './rtcLink.js'
import { findRoom, refreshSeconds, signListing } from './directory.js'
import { nowSeconds, openSignalPeer, readListings } from './nostr.js'

const deadlineMs = 15000

async function discoverHost(relayUrl) {
    const listings = await readListings(relayUrl)
    const rooms = new Map()
    for (const listing of listings) {
        const id = listing.tags.find(([tag]) => tag === 'd')?.[1]
        if (!rooms.has(id)) rooms.set(id, [])
        rooms.get(id).push(listing)
    }

    const results = Array.from(rooms, ([id, events]) => findRoom(events, id, nowSeconds()))
    const room = results.filter(result => result.status === 'open')
        .sort((a, b) => b.room.updated - a.room.updated)[0]?.room
    if (room) return room.host
    if (results.some(result => result.status === 'full')) throw new Error('Комната заполнена')
    if (results.some(result => result.status === 'conflict')) throw new Error('Спорная смена хоста')
    if (results.some(result => result.status === 'expired')) throw new Error('Объявление устарело')
    throw new Error('Нет открытых комнат. Сначала создайте комнату в другой вкладке')
}

function endpoint() {
    const pc = new RTCPeerConnection({ iceServers: [] })
    const channel = pc.createDataChannel('probe', { negotiated: true, id: 0, ordered: true })
    return { pc, channel }
}

export async function hostLocalRoom({ relayUrl, log }) {
    let guest
    let closed = false
    let updated = 0
    const attempts = new Set()
    const peer = await openSignalPeer(relayUrl, acceptOffer)
    const room = { id: peer.identity.publicKey, host: peer.identity, chain: [], limit: 2 }

    function publish(occupancy) {
        updated = Math.max(updated + 1, nowSeconds())
        return peer.publish(signListing(room, updated, [], occupancy))
    }

    function refresh() {
        publish(guest ? 2 : 1).catch(() => log('Обновление каталога не подтверждено'))
    }

    function release(connection, reason) {
        if (guest !== connection) return
        guest = null
        clearTimeout(connection.timer)
        connection.pc.close()
        if (!closed) {
            log(reason)
            refresh()
        }
    }

    async function acceptOffer(sender, { roomId, attempt, description }) {
        if (closed || guest || roomId !== room.id || description?.type !== 'offer' || attempts.has(attempt)) return
        attempts.add(attempt)
        const connection = endpoint()
        guest = connection
        const { pc, channel } = connection
        connection.timer = setTimeout(() => release(connection, 'Гость не подтвердил вход'), deadlineMs)
        channel.onclose = () => release(connection, 'Гость вышел, вход снова открыт')
        channel.onmessage = event => {
            if (event.data !== 'ping' || guest !== connection) return
            clearTimeout(connection.timer)
            channel.onmessage = null
            channel.send('pong')
            log('Получен ping от гостя, отправлен pong по WebRTC')
            refresh()
        }

        try {
            await pc.setRemoteDescription(description)
            const answer = await describe(pc)
            if (guest === connection) await peer.send(sender, { roomId, attempt, description: answer })
        } catch {
            release(connection, 'Не удалось ответить гостю')
        }
    }

    try {
        await publish(1)
    } catch (error) {
        peer.close()
        throw error
    }

    log('Комната опубликована. Откройте стенд в другой вкладке и войдите в комнату')
    const interval = setInterval(refresh, refreshSeconds * 1000)
    return {
        async close() {
            closed = true
            clearInterval(interval)
            if (guest) release(guest)
            try {
                await publish(0)
            } catch {
                log('Закрытие не подтверждено, объявление исчезнет по сроку')
            } finally {
                peer.close()
            }
        }
    }
}

export async function joinLocalRoom({ relayUrl, log }) {
    const host = await discoverHost(relayUrl)
    const attempt = crypto.randomUUID()
    let accept
    const response = new Promise(resolve => { accept = resolve })
    const peer = await openSignalPeer(relayUrl, (sender, message) => {
        if (sender === host && message.roomId === host && message.attempt === attempt
            && message.description?.type === 'answer') accept(message.description)
    })
    let progress = 'Не удалось подготовить предложение WebRTC'
    let timer
    const { pc, channel } = endpoint()
    const confirmed = new Promise((resolve, reject) => {
        channel.onopen = () => channel.send('ping')
        channel.onmessage = event => {
            if (event.data === 'pong') resolve()
        }
        channel.onclose = () => reject(new Error('Канал WebRTC закрыт до подтверждения'))
    })

    async function negotiate() {
        const description = await describe(pc)
        await peer.send(host, { roomId: host, attempt, description })
        progress = 'Хост не ответил'
        const answer = await response
        progress = 'Хост ответил, но обмен по WebRTC не подтверждён'
        await pc.setRemoteDescription(answer)
    }

    try {
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(progress)), deadlineMs)
        })
        await Promise.race([Promise.all([negotiate(), confirmed]), deadline])
        log('Комната найдена. Получен pong от хоста по WebRTC')
        channel.onclose = () => log('Связь с хостом закрыта')
        return { close: () => pc.close() }
    } catch (error) {
        pc.close()
        throw error
    } finally {
        clearTimeout(timer)
        peer.close()
    }
}
