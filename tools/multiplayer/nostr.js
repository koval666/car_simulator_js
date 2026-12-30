import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
import { AbstractRelay } from 'nostr-tools/relay'
import { collectListings, openRelayPool, relayFailure } from './relayPool.js'
import { findRoom, listingKind, pairTag, refreshSeconds, signalKind, signalSeconds, signListing, transferRoom, ttlSeconds } from './directory.js'

export const candidateLimit = 12
const timeoutMs = 3000
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const key = /^[a-f0-9]{64}$/

class ExternalRelay {
    url

    constructor(url) {
        this.url = url
        Object.freeze(this)
    }
}

export function externalRelay(url) {
    if (typeof url !== 'string' || url.length > 256 || !/^wss:\/\/[^\s@?#\\]+$/.test(url)
        || !URL.canParse(url)) throw new Error('Укажите адрес wss:// без учётных данных, параметров и фрагмента')

    return new ExternalRelay(new URL(url).href)
}

function relayAddresses(relayUrl) {
    const addresses = Array.isArray(relayUrl) ? relayUrl : [relayUrl]
    if (!addresses.length || addresses.length > 4) throw new Error('Укажите от одного до четырёх реле')
    const external = addresses[0] instanceof ExternalRelay
    const unique = new Map()
    for (const address of addresses) {
        if ((address instanceof ExternalRelay) !== external) throw new Error('Нельзя смешивать локальные и внешние реле')
        unique.set(external ? address.url : localAddress(address), address)
    }
    return [...unique.values()]
}

export function pairIceServers(relayUrl, stunUrl) {
    if (!stunUrl) return []
    const match = /^stun:([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(stunUrl)
    if (!(relayAddresses(relayUrl)[0] instanceof ExternalRelay) || !match || stunUrl.length > 256
        || match[2] && (+match[2] < 1 || +match[2] > 65535)
        || !URL.canParse('https://' + match[1])) {
        throw new Error('Для внешнего режима укажите STUN в формате stun:адрес:порт или оставьте поле пустым')
    }

    return [{ urls: stunUrl }]
}

function createIdentity() {
    const secretKey = generateSecretKey()
    return { secretKey, publicKey: getPublicKey(secretKey) }
}

function localAddress(url) {
    const base = import.meta.env.VITE_MULTIPLAYER_RELAY
    const standalone = import.meta.env.VITE_MULTIPLAYER_STATIC
    if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(base)
        || standalone && location.origin !== 'http://127.0.0.1:5180'
        || !['/a', '/b', '/reject', '/offline'].some(path => url === base + path)) {
        throw new Error('Локальное реле недоступно по этому адресу')
    }
    return url
}

function closeAfterSubscriptions(relay) {
    // nostr-tools отправляет CLOSE подписки в микрозадаче, когда сокет ещё должен быть открыт.
    for (const subscription of relay.openSubs.values()) subscription.close()
    queueMicrotask(() => relay.close())
}

async function connect(address, signal, relayTimeoutMs, extendedTurn = false) {
    signal?.throwIfAborted()
    const external = address instanceof ExternalRelay
    const url = external ? address.url : localAddress(address)
    let windowStart = performance.now()
    let events = 0
    const relay = new AbstractRelay(url, {
        verifyEvent(event) {
            if (external) {
                const now = performance.now()
                if (now - windowStart >= 10000) {
                    windowStart = now
                    events = 0
                }
                const signalLimit = extendedTurn ? 4 * (candidateLimit + 3) : 16
                if (++events > (event.kind === signalKind ? signalLimit : 40)) {
                    relay.close()
                    return false
                }
            }
            if (typeof event.content !== 'string' || event.content.length > 32768
                || !Number.isSafeInteger(event.created_at) || event.created_at > nowSeconds() + 5
                || !Array.isArray(event.tags) || event.tags.length > 3
                || event.tags.some(tag => !Array.isArray(tag) || tag.length !== 2
                    || tag.some(value => typeof value !== 'string' || value.length > 64))) return false
            return verifyEvent(event)
        }
    })
    relay.publishTimeout = relayTimeoutMs ?? (external ? 6000 : timeoutMs)
    relay.onnotice = () => {}
    const pending = new AbortController()
    const timer = setTimeout(() => pending.abort(), relay.publishTimeout)
    function cancel() {
        if (!relay.connected) {
            pending.abort()
            relay.close()
            return
        }

        closeAfterSubscriptions(relay)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
        await relay.connect({ abort: pending.signal })
        signal?.throwIfAborted()
        return relay
    } catch {
        relay.close()
        const error = new Error('Не удалось подключиться к реле Nostr')
        if (pending.signal.aborted && !signal?.aborted) error.relayResult = 'timeout'
        throw error
    } finally {
        clearTimeout(timer)
    }
}

async function subscribe(relay, filter, onevent, onDisconnect) {
    let timer
    try {
        await new Promise((resolve, reject) => {
            // Библиотека вызывает oneose и при тайм-ауте, поэтому ограничиваем ожидание раньше.
            timer = setTimeout(() => {
                reject(Object.assign(new Error('Нет ответа на запрос Nostr'), { relayResult: 'timeout' }))
            }, relay.publishTimeout)
            const subscription = relay.subscribe([filter], {
                onevent,
                oneose: resolve,
                eoseTimeout: relay.publishTimeout * 2,
                onclose(reason) {
                    reject(Object.assign(new Error('Поиск Nostr недоступен'), { relayResult: relayFailure(reason) }))
                    subscription.receivedEose()
                    onDisconnect?.()
                }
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
    const now = nowSeconds()
    const key = getConversationKey(sender.secretKey, recipient)
    const content = encrypt(JSON.stringify(message), key)
    if (content.length > 32768) throw new Error('Параметры WebRTC превышают ограничение стенда')
    return finalizeEvent({
        kind: signalKind,
        created_at: now,
        tags: [['p', recipient], ['expiration', String(now + signalSeconds)]],
        content
    }, sender.secretKey)
}

export function readIceCandidate(value) {
    if (!value || typeof value !== 'object') return
    const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value
    if (typeof candidate !== 'string' || candidate.length > 2048 || !/^candidate:[ -~]+$/.test(candidate)
        || sdpMid == null && sdpMLineIndex == null
        || sdpMLineIndex != null && (!Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 65535)) return
    for (const token of [sdpMid, usernameFragment]) {
        if (token != null && (typeof token !== 'string' || !/^[!-~]{1,256}$/.test(token))) return
    }
    return { candidate, sdpMid, sdpMLineIndex, usernameFragment }
}

function receiveSignal(peer, event, seen, onMessage, onCandidate, onRoom) {
    const now = nowSeconds()
    const expires = event.created_at + signalSeconds
    if (expires <= now || seen.has(event.id) || event.tags.length !== 2
        || event.tags[0][0] !== 'p' || event.tags[0][1] !== peer.publicKey
        || event.tags[1][0] !== 'expiration' || event.tags[1][1] !== String(expires)) return

    for (const [id, until] of seen) {
        if (until <= now) seen.delete(id)
    }
    seen.set(event.id, expires)

    let message
    try {
        const key = getConversationKey(peer.secretKey, event.pubkey)
        message = JSON.parse(decrypt(event.content, key))
    } catch {
        return
    }
    if (typeof message?.attempt !== 'string' || !uuid.test(message.attempt)
        || typeof message.roomId !== 'string' || !key.test(message.roomId) && !uuid.test(message.roomId)) return

    const proof = typeof message.proof === 'string' && key.test(message.proof) ? message.proof : undefined
    const envelope = { roomId: message.roomId, attempt: message.attempt, proof }
    if (message.turn !== undefined) {
        if (message.turn !== 'available' && message.turn !== 'relay') return
        envelope.turn = message.turn
    }
    if (message.turn === 'available' && message.turnVersion === 2) {
        envelope.turnVersion = 2
        envelope.turnTls = message.turnTls === true
        envelope.turnAdmission = message.turnAdmission === true
    }
    if (message.turnStage !== undefined || message.turnMode !== undefined) {
        if (message.turn !== 'relay' || ![1, 2, 3].includes(message.turnStage)
            || !['guest', 'host', 'both'].includes(message.turnMode)) return
        envelope.turnStage = message.turnStage
        envelope.turnMode = message.turnMode
    }
    if (message.room !== undefined) {
        onRoom?.(event.pubkey, envelope, message.room)
        return
    }
    if (message.candidate !== undefined) {
        if (!onCandidate || message.description !== undefined) return
        const candidate = readIceCandidate(message.candidate)
        if (candidate) onCandidate(event.pubkey, { ...envelope, candidate })
        return
    }

    const { type, sdp } = message.description ?? {}
    if (!['offer', 'answer'].includes(type) || typeof sdp !== 'string' || !sdp.length || sdp.length > 16384) return
    onMessage(event.pubkey, { ...envelope, description: { type, sdp } })
}

function waitForHost(relay, invitation) {
    return new Promise((resolve, reject) => {
        const filter = { kinds: [listingKind], '#d': [invitation.tag], limit: 0 }
        const timer = setTimeout(() => subscription.close(), relay.publishTimeout)
        const subscription = relay.subscribe([filter], {
            eoseTimeout: relay.publishTimeout * 2,
            oneose: () => clearTimeout(timer),
            onevent(event) {
                // Локальная лента возвращает историю даже при limit: 0. Повтор ждёт свежего объявления.
                if (!subscription.eosed || !invitation.accepts(event, nowSeconds())) return
                resolve(event.pubkey)
                subscription.close()
            },
            onclose() {
                subscription.receivedEose()
                reject(new Error('Поиск проверки остановлен'))
            }
        })
    })
}

export async function openSignalPeer(relayUrl, onMessage, options) {
    const settings = options ?? {}
    const { identity = createIdentity(), onConnected, onCandidate, relayTimeoutMs } = settings
    const seen = new Map()
    const filter = { kinds: [signalKind], '#p': [identity.publicKey], limit: 0 }

    async function start(address, signal, disconnected) {
        const relay = await connect(address, signal, relayTimeoutMs, settings.extendedTurn)
        try {
            signal.throwIfAborted()
            onConnected?.()
            await subscribe(relay, filter,
                event => receiveSignal(identity, event, seen, onMessage, onCandidate, settings.onRoom),
                () => disconnected(relay))
            return relay
        } catch (error) {
            relay.close()
            throw error
        }
    }

    const pool = await openRelayPool(relayAddresses(relayUrl), start, settings)

    async function publish(event, operation = 'listing', waitForAll = false) {
        return pool.publish(event, operation, waitForAll).catch(() => {
            throw new Error('Реле не подтвердило запись объявления')
        })
    }

    async function send(recipient, message) {
        const event = signSignal(identity, recipient, message)
        try {
            return await pool.publish(event, 'signal')
        } catch (error) {
            let code = 'sending'
            // nostr-tools передаёт тайм-аут и ответ OK=false как Error без отдельного кода.
            if (error.message === 'publish timed out') code = 'sendTimeout'
            else if (/^(invalid|blocked|rate-limited|restricted|duplicate|pow|error):/.test(error.message)) {
                code = 'rejected'
            }
            throw Object.assign(new Error('Реле не подтвердило отправку параметров WebRTC'), { code })
        }
    }

    return {
        identity,
        get connected() { return pool.connected },
        send,
        publish,
        publishBeforeClose: event => publish(event, 'listing', true),
        waitForHost: invitation => waitForHost(pool.first, invitation),
        close: pool.close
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

export async function readListings(relayUrl, roomId, onRelay = undefined, tag = pairTag) {
    const now = nowSeconds()
    const filter = roomId
        ? { '#d': [roomId], since: now - 2 * ttlSeconds, limit: 34 }
        : { '#t': [tag], since: now - ttlSeconds, limit: 32 }
    return collectListings(relayAddresses(relayUrl), address => readRelayListings(address, filter), onRelay)
}

async function readRelayListings(url, filter) {
    const events = []
    let characters = 0
    const relay = await connect(url)
    try {
        await subscribe(relay, { kinds: [listingKind], ...filter }, event => {
            characters += event.content.length
            if (events.length >= filter.limit || characters > 65536) {
                closeAfterSubscriptions(relay)
                return
            }
            events.push(event)
        })
        if (filter['#d'] && events.length === filter.limit) throw new Error('Слишком много объявлений одной комнаты')
        return events
    } finally {
        closeAfterSubscriptions(relay)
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
