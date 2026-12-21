import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
import { Relay } from 'nostr-tools/relay'
import { findRoom, listingKind, refreshSeconds, signListing, transferRoom, ttlSeconds } from './directory.js'

const signalKind = 21375
const timeoutMs = 3000

function createIdentity() {
    const secretKey = generateSecretKey()
    return { secretKey, publicKey: getPublicKey(secretKey) }
}

function connect(url) {
    const base = import.meta.env.VITE_MULTIPLAYER_RELAY
    if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(base)
        || !['/a', '/b', '/reject', '/offline'].some(path => url === base + path)) {
        throw new Error('Стенд допускает только локальное реле')
    }
    return Relay.connect(url, { timeout: timeoutMs })
}

async function subscribe(relay, filter, onevent) {
    let timer
    try {
        await new Promise((resolve, reject) => {
            // Библиотека вызывает oneose и при тайм-ауте, поэтому ограничиваем ожидание раньше.
            timer = setTimeout(() => reject(new Error('Нет ответа на запрос Nostr')), timeoutMs)
            relay.subscribe([filter], {
                onevent,
                oneose: resolve,
                eoseTimeout: timeoutMs * 2,
                onclose: () => reject(new Error('Поиск Nostr недоступен'))
            })
        })
    } finally {
        clearTimeout(timer)
    }
}

export function nowSeconds() {
    return Math.floor(Date.now() / 1000)
}

function signSignal(sender, recipient, message) {
    const key = getConversationKey(sender.secretKey, recipient)
    return finalizeEvent({
        kind: signalKind,
        created_at: nowSeconds(),
        tags: [['p', recipient]],
        content: encrypt(JSON.stringify(message), key)
    }, sender.secretKey)
}

function receiveSignal(peer, event, onMessage) {
    if (event.content.length > 64000 || Math.abs(nowSeconds() - event.created_at) > 30) return

    let message
    try {
        const key = getConversationKey(peer.secretKey, event.pubkey)
        message = JSON.parse(decrypt(event.content, key))
    } catch {
        return
    }
    if (typeof message?.attempt !== 'string' || typeof message.roomId !== 'string') return
    onMessage(event.pubkey, message)
}

export async function openSignalPeer(relayUrl, onMessage, identity = createIdentity()) {
    const relay = await connect(relayUrl)
    try {
        await subscribe(relay, { kinds: [signalKind], '#p': [identity.publicKey] },
            event => receiveSignal(identity, event, onMessage))
        return {
            identity,
            get connected() { return relay.connected },
            send: (recipient, message) => relay.publish(signSignal(identity, recipient, message)),
            publish: listing => relay.publish(listing),
            close: () => relay.close()
        }
    } catch (error) {
        relay.close()
        throw error
    }
}

export async function openSignalNetwork({ size, relayUrl }) {
    const peers = new Map()
    const attempts = new Map()
    const pending = new Map()
    const roomId = crypto.randomUUID()

    function receive(id, sender, message) {
        const request = pending.get(message.attempt)
        if (message.roomId !== roomId || !request || request.sender !== sender || request.to !== id
            || request.type !== message.description?.type) return

        pending.delete(message.attempt)
        request.resolve(message.description)
    }

    function close() {
        for (const request of pending.values()) request.reject(new Error('Сигнализация остановлена'))
        for (const peer of peers.values()) peer.close()
        peers.clear()
        attempts.clear()
        pending.clear()
    }

    async function signal(from, to, description) {
        const offer = description.type === 'offer'
        const pair = offer ? `${from}/${to}` : `${to}/${from}`
        const attempt = offer ? crypto.randomUUID() : attempts.get(pair)
        if (!attempt) throw new Error('Ответ без предложения WebRTC')

        if (offer) attempts.set(pair, attempt)
        else attempts.delete(pair)

        const sender = peers.get(from)
        const recipient = peers.get(to).identity.publicKey
        let timer
        const delivery = new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Сигнал WebRTC не получен')), timeoutMs)
            pending.set(attempt, { sender: sender.identity.publicKey, to, type: description.type, resolve, reject })
        })

        try {
            const publication = sender.send(recipient, { roomId, attempt, description })
            const [received] = await Promise.all([delivery, publication])
            return received
        } finally {
            clearTimeout(timer)
            pending.delete(attempt)
        }
    }

    try {
        for (let id = 1; id <= size; id++) {
            const peer = await openSignalPeer(relayUrl, (sender, message) => receive(id, sender, message))
            peers.set(id, peer)
        }
        return { signal, close }
    } catch (error) {
        close()
        throw error
    }
}

export async function readListings(url, roomId) {
    const filter = roomId ? { '#d': [roomId] } : { '#t': ['pair'] }
    const events = []
    const relay = await connect(url)
    try {
        await subscribe(relay, { kinds: [listingKind], ...filter }, event => events.push(event))
        return events
    } finally {
        relay.close()
    }
}

function check(condition, message) {
    if (!condition) throw new Error(message)
}

async function inspectSignals(url, observer) {
    const network = await openSignalNetwork({ size: 2, relayUrl: url })
    try {
        const marker = crypto.randomUUID()
        const events = []
        let observed
        const received = new Promise(resolve => { observed = resolve })
        await subscribe(observer, { kinds: [signalKind] }, event => {
            events.push(event)
            if (events.length >= 2) observed()
        })
        const offer = await network.signal(1, 2, { type: 'offer', sdp: marker })
        const answer = await network.signal(2, 1, { type: 'answer', sdp: marker })
        check(offer.sdp === marker && answer.sdp === marker, 'Адресаты не получили параметры')

        const outsider = createIdentity()
        await Promise.race([received, new Promise(resolve => setTimeout(resolve, timeoutMs))])
        check(events.length >= 2, 'Наблюдатель не увидел адресные события')
        for (const event of events) {
            check(!JSON.stringify(event).includes(marker), 'Параметры переданы открыто')
            const key = getConversationKey(outsider.secretKey, event.pubkey)
            try {
                decrypt(event.content, key)
            } catch {
                continue
            }
            throw new Error('Посторонний прочитал параметры')
        }
        return true
    } finally {
        network.close()
    }
}

export async function runDirectoryExperiment({ relayUrls, log }) {
    const [primary, secondary, readOnly, unavailable] = relayUrls
    const host = createIdentity()
    const room = { id: host.publicKey, host, chain: [] }
    const reserve = createIdentity()
    const now = nowSeconds()
    const a = await connect(primary)
    let b
    let blocked

    try {
        b = await connect(secondary)
        blocked = await connect(readOnly)
        const initial = signListing(room, now - refreshSeconds * 2)
        const empty = await readListings(primary, room.id)
        check(findRoom(empty, room.id, now).status === 'empty', 'Ожидался пустой результат')

        const rejected = await blocked.publish(initial).then(() => false, error => error.message === 'blocked: read only')
        const offline = await readListings(unavailable, room.id)
            .then(() => false, error => error.message === 'Поиск Nostr недоступен')
        check(rejected && offline, 'Отказы реле не различаются')
        log('Пустой результат, отказ в записи и сбой поиска различены')

        const previous = signListing(room, now - refreshSeconds, [reserve.publicKey], 2)
        const current = signListing(room, now, [reserve.publicKey], 3)
        for (const event of [initial, previous, current]) {
            await Promise.all([a.publish(event), b.publish(event)])
        }

        const first = await readListings(primary, room.id)
        const second = await readListings(secondary, room.id)
        const copies = [...first, ...second]
        const latest = findRoom(copies, room.id, now)
        check(first[0]?.id === current.id && second[0]?.id === current.id && latest.room?.data.occupancy === 3,
            'Обновление не найдено на обоих реле')
        check(findRoom(copies, room.id, now + ttlSeconds - 1).status === 'open'
            && findRoom([...copies, current], room.id, now + ttlSeconds).status === 'expired'
            && findRoom(copies, room.id, now - 6).status === 'empty', 'Не соблюдён срок объявления')
        log(`Две копии объединены. Модель времени с шагом ${refreshSeconds} с, повтор скрыт на ${ttlSeconds}-й секунде`)

        const next = transferRoom(room, reserve, now)
        const fake = createIdentity()
        const forged = transferRoom({ ...next, host: fake }, fake, now)
        await a.publish(signListing(forged, now))
        const successor = signListing(next, now)
        await Promise.all([a.publish(successor), b.publish(successor)])
        const updates = await readListings(primary, room.id)
        const migrated = findRoom([...updates, previous], room.id, now)
        check(migrated.room?.host === reserve.publicKey && updates.length === 3,
            'Смена ключа, подмена поколения или повтор объявления обработаны неверно')

        let chain = next
        for (let i = 0; i < 11; i++) chain = transferRoom(chain, createIdentity(), now)
        await b.publish(signListing(chain, now))
        const history = await readListings(secondary, room.id)
        const result = findRoom(history, room.id, now)
        check(result.room?.host === chain.host.publicKey, 'Не подтверждена цепочка смен хоста')

        const fork = transferRoom(room, createIdentity(), now)
        await a.publish(signListing(fork, now))
        const rivals = await readListings(primary, room.id)
        const conflict = findRoom([...rivals, ...history], room.id, now).status === 'conflict'
        check(conflict, 'При спорной передаче выбран случайный автор')
        await b.publish(signListing(chain, now + 1, [], 0))
        const closed = await readListings(secondary, room.id)
        check(findRoom(closed, room.id, now + 1).status === 'closed', 'Осталось открытое объявление')
        const generation = result.room.data.generation
        log(`Подтверждено смен хоста — ${generation}. Подмена и повтор отклонены, конфликт блокирует вход, закрытие принято`)

        const privateSignal = await inspectSignals(primary, a)
        log('Подписчик видит события, но не прочитал предложение и ответ чужим ключом')
        return { rooms: 1, copies: copies.length, generation, ttlSeconds, rejected, conflict, offline, privateSignal }
    } finally {
        a.close()
        b?.close()
        blocked?.close()
    }
}
