import { createLiveLink } from './liveLink.js'
import { findRoom, readSuccessor, refreshSeconds, signListing, transferRoom } from './directory.js'
import { nowSeconds, openSignalPeer, pairIceServers, readListings } from './nostr.js'

const deadlineMs = 15000
const unavailable = {
    closed: 'Комната закрыта',
    full: 'Комната заполнена',
    conflict: 'Спорная смена хоста',
    expired: 'Объявление устарело',
    stale: 'Реле вернули более старое объявление. Повторите поиск',
    incompatible: 'Несовместимая версия комнаты',
    empty: 'Объявление не найдено'
}

export async function listLocalRooms(relayUrl, onRelay) {
    const listings = await readListings(relayUrl, undefined, onRelay)
    const groups = new Map()
    for (const listing of listings) {
        const id = listing.tags.find(([tag]) => tag === 'd')?.[1]
        if (!groups.has(id)) groups.set(id, [])
        groups.get(id).push(listing)
    }

    const now = nowSeconds()
    const rooms = Array.from(groups).flatMap(([id, events]) => {
        const { room } = findRoom(events, id, now)
        if (room?.data.limit !== 2) return []
        const { name, generation, occupancy, limit } = room.data
        const { authors, updated, expires } = room
        return [{ id, name, generation, occupancy, limit, authors, updated, expires }]
    })
    return rooms.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

export function hostLocalRoom(options) {
    return startLocalRoom(options, null)
}

export async function joinLocalRoom(options) {
    const { relayUrl, onRelay, listing } = options
    const roomId = listing.id
    const events = await readListings(relayUrl, roomId, onRelay)
    const { room, status } = findRoom(events, roomId, nowSeconds(), listing)
    if (!room) throw new Error(unavailable[status])
    if (room.data.limit !== 2) throw new Error('Нужна комната для двух игроков')
    return startLocalRoom(options, room)
}

function waitForReply() {
    let resolve, reject
    const promise = new Promise((accept, fail) => {
        resolve = accept
        reject = fail
    })
    return { promise, resolve: () => resolve(), reject: error => reject(error) }
}

async function startLocalRoom({ relayUrl, log, hz, stunUrl, onRelay }, listing) {
    const iceServers = pairIceServers(relayUrl, stunUrl)
    let role = listing ? 'guest' : 'host'
    let peer, connection, pendingEntry, pendingTransfer, interval
    const attempts = new Map()
    let updated = 0

    peer = await openSignalPeer(relayUrl, receiveSignal, { onRelay })
    const identity = peer.identity
    const room = {
        id: listing?.authors[0] ?? identity.publicKey,
        host: identity,
        chain: listing?.data.chain ?? [],
        limit: 2
    }

    function report() {
        return {
            role,
            id: room.id,
            generation: room.chain.length,
            connected: !!connection?.ready,
            catalogEnabled: !!peer?.connected,
            metrics: connection?.metrics
        }
    }

    async function publish(occupancy) {
        const now = nowSeconds()
        if (updated >= now + 5) throw new Error('Слишком частое обновление комнаты')
        updated = Math.max(updated + 1, now)
        const event = signListing(room, updated, [], occupancy)
        return occupancy === 0 ? peer.publishBeforeClose(event) : peer.publish(event)
    }

    function refresh() {
        if (role !== 'host' || !peer?.connected || pendingTransfer?.sent) return
        publish(connection?.ready ? 2 : 1).catch(() => log('Обновление каталога не подтверждено'))
    }

    async function setCatalogEnabled(enabled) {
        if (role === 'closed' || pendingTransfer) throw new Error('Недоступно при выходе из комнаты')
        if (!enabled) {
            peer?.close()
            peer = null
            log('Соединение с Nostr отключено')
            return
        }

        if (peer?.connected) return
        peer?.close()
        const next = await openSignalPeer(relayUrl, receiveSignal, { identity, onRelay })
        if (role === 'closed') return next.close()

        peer = next
        if (role === 'host') await publish(connection?.ready ? 2 : 1)
        log('Соединение с Nostr восстановлено')
    }

    function disconnect() {
        clearTimeout(connection?.timer)
        connection?.link.close()
        connection = null
    }

    async function close() {
        if (role === 'closed') return
        const withdraw = role === 'host' && !pendingTransfer?.sent
        role = 'closed'
        clearInterval(interval)
        disconnect()
        pendingTransfer?.reject(new Error('Выход во время передачи комнаты'))
        try {
            if (withdraw) {
                if (peer?.connected) await publish(0)
                else log('Каталог отключён, объявление исчезнет по сроку')
            }
        } catch {
            log('Закрытие не подтверждено, объявление исчезнет по сроку')
        } finally {
            peer?.close()
            peer = null
        }
    }

    function release(current, reason) {
        if (current !== connection) return
        disconnect()
        pendingEntry?.ready.reject(new Error(reason))
        pendingTransfer?.reject(new Error('Связь прервалась при передаче комнаты'))
        log(reason)
        if (role === 'guest') close()
        else if (current.ready) refresh()
    }

    function connect(remote, attempt) {
        let metrics
        const link = createLiveLink({
            role, hz, iceServers,
            onMetrics: value => { metrics = value },
            onClose: reason => release(current, reason),
            onEvent(data) {
                if (current !== connection) return
                try {
                    receiveTransfer(current, JSON.parse(data))
                } catch {
                    release(current, 'Некорректное сообщение о передаче комнаты')
                }
            },
            onReady() {
                if (connection !== current) return
                clearTimeout(current.timer)
                current.ready = true
                pendingEntry?.ready.resolve()
                log('Обмен по двум каналам WebRTC подтверждён')
                refresh()
            }
        })
        const timer = setTimeout(() => {
            if (pendingEntry) pendingEntry.ready.reject(new Error(pendingEntry.progress))
            else release(current, 'Гость не подтвердил вход')
        }, deadlineMs)
        const current = { remote, attempt, ready: false, timer, link, get metrics() { return metrics } }
        connection = current
        return current
    }

    async function receiveSignal(sender, { roomId, attempt, description }) {
        if (roomId !== room.id || !peer?.connected) return
        if (role === 'guest' && pendingEntry?.awaitingAnswer && sender === connection.remote
            && attempt === connection.attempt && description?.type === 'answer') {
            const entry = pendingEntry
            entry.awaitingAnswer = false
            entry.progress = 'Хост ответил, но обмен по WebRTC не подтверждён'
            try {
                await connection.link.pc.setRemoteDescription(description)
            } catch {
                entry.ready.reject(new Error('Не удалось принять ответ WebRTC'))
            }
            return
        }

        if (role !== 'host' || connection || pendingTransfer || description?.type !== 'offer'
            || attempts.has(attempt)) return

        const now = nowSeconds()
        for (const [id, expires] of attempts) {
            if (expires <= now) attempts.delete(id)
        }
        if (attempts.size >= 8) return
        attempts.set(attempt, now + 35)
        let current
        try {
            current = connect(sender, attempt)
            await current.link.pc.setRemoteDescription(description)
            const answer = await current.link.describe()
            if (current === connection) await peer.send(sender, { roomId, attempt, description: answer })
        } catch {
            if (current && current !== connection) return
            if (current?.ready) log('Реле не подтвердили ответ, обмен по WebRTC продолжается')
            else if (current) release(current, 'Не удалось ответить гостю')
            else log('Не удалось открыть WebRTC')
        }
    }

    async function enter(host) {
        const attempt = crypto.randomUUID()
        const current = connect(host, attempt)
        const entry = {
            awaitingAnswer: false,
            ready: waitForReply(),
            progress: 'Не удалось подготовить предложение WebRTC'
        }
        pendingEntry = entry

        async function negotiate() {
            const description = await current.link.describe()
            if (current !== connection) return
            entry.awaitingAnswer = true
            entry.progress = 'Хост не ответил'
            await peer.send(host, { roomId: room.id, attempt, description })
        }

        try {
            negotiate().catch(entry.ready.reject)
            await entry.ready.promise
        } finally {
            pendingEntry = null
        }
    }

    async function transfer() {
        if (role !== 'host' || !connection?.ready || pendingTransfer || !peer?.connected) {
            throw new Error('Передача требует связи с гостем и каталогом')
        }

        const next = transferRoom(room, { publicKey: connection.remote }, nowSeconds())
        const token = crypto.randomUUID()
        const request = { token, proof: next.chain[room.chain.length], sent: false, ...waitForReply() }
        pendingTransfer = request
        const timer = setTimeout(() => request.reject(new Error('Передача не подтверждена')), deadlineMs)
        try {
            if (!connection.link.sendEvent(JSON.stringify({ type: 'prepare', token }))) {
                throw new Error('Не удалось запросить передачу')
            }
            await request.promise
            log('Гость подтвердил публикацию и стал хостом')
        } finally {
            clearTimeout(timer)
            if (request.sent) await close()
            pendingTransfer = null
        }
    }

    function receiveTransfer(current, { type, token, proof }) {
        if (typeof token !== 'string' || token.length !== 36) return
        if (role === 'guest') {
            if (type === 'prepare') {
                current.token = peer?.connected ? token : null
                current.link.sendEvent(JSON.stringify({ type: current.token ? 'ready' : 'offline', token }))
            } else if (type === 'grant' && current.token === token) {
                current.token = null
                const successor = readSuccessor(proof, current.remote, room.id, room.chain.length + 1)
                if (successor === identity.publicKey) takeOver(current, token, proof)
            }
            return
        }

        if (pendingTransfer?.token !== token) return
        if (type === 'offline') {
            pendingTransfer.reject(new Error('Гостю нужно восстановить связь с каталогом'))
        } else if (type === 'ready' && !pendingTransfer.sent) {
            const grant = { type: 'grant', token, proof: pendingTransfer.proof }
            pendingTransfer.sent = current.link.sendEvent(JSON.stringify(grant))
            if (!pendingTransfer.sent) pendingTransfer.reject(new Error('Не удалось отправить передачу'))
        } else if (type === 'published' && pendingTransfer.sent) {
            pendingTransfer.resolve()
        }
    }

    async function takeOver(current, token, proof) {
        role = 'host'
        room.chain.push(proof)
        connection = null
        try {
            await publish(1)
            if (role === 'closed') return
            current.link.sendEvent(JSON.stringify({ type: 'published', token }))
            log('Комната принята и опубликована, вы стали хостом')
        } catch {
            log('Публикация после передачи не подтверждена. Проверьте подключение к каталогу')
        } finally {
            setTimeout(() => current.link.close(), 1000)
        }
    }

    try {
        if (listing) await enter(listing.host)
        else {
            await publish(1)
            log('Комната опубликована, ожидаем гостя')
        }
        interval = setInterval(refresh, refreshSeconds * 1000)
        return { close, transfer, setCatalogEnabled, report }
    } catch (error) {
        await close()
        throw error
    }
}
