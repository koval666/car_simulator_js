import { matchFilters } from 'nostr-tools/filter'
import { verifyEvent } from 'nostr-tools/pure'
import { WebSocketServer } from 'ws'
import { acceptsRoomListing, listingKind, roomTag, signalKind, signalSeconds, ttlSeconds } from './directory.js'

const relayPaths = ['/a', '/b', '/reject', '/offline', '/trystero']

function rememberAnnouncement(records, event) {
    if (event.kind < 30000 || event.kind >= 40000) return

    const name = event.tags.find(([tag]) => tag === 'd')?.[1] ?? ''
    const key = `${event.kind}:${event.pubkey}:${name}`
    const previous = records.get(key)
    if (previous && (previous.created_at > event.created_at ||
        (previous.created_at === event.created_at && previous.id <= event.id))) return

    records.delete(key)
    records.set(key, event)
    if (records.size > 256) records.delete(records.keys().next().value)
}

function connectClient(socket, path, relay, acceptsMessage) {
    const subscriptions = new Map()
    relay.clients.set(socket, subscriptions)
    socket.on('close', () => relay.clients.delete(socket))
    socket.on('error', () => socket.terminate())

    socket.on('message', (bytes, binary) => {
        try {
            const message = JSON.parse(bytes.toString())
            if (acceptsMessage && !acceptsMessage(message, subscriptions, bytes.length, binary)) {
                socket.terminate()
                return
            }

            const [type, value, ...filters] = message
            if (type === 'CLOSE') {
                subscriptions.delete(value)
            } else if (type === 'REQ') {
                if (path === '/offline') {
                    socket.send(JSON.stringify(['CLOSED', value, 'error: offline']))
                    return
                }

                subscriptions.set(value, filters)
                for (const event of relay.records?.values() ?? []) {
                    if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', value, event]))
                }
                socket.send(JSON.stringify(['EOSE', value]))
            } else if (type === 'EVENT') {
                if (path === '/reject' || !verifyEvent(value)) {
                    const reason = path === '/reject' ? 'blocked: read only' : 'invalid: signature'
                    socket.send(JSON.stringify(['OK', value.id, false, reason]))
                    return
                }

                if (relay.records && (path !== phoneRelayPath || value.tags[2]?.[1] === roomTag)) {
                    rememberAnnouncement(relay.records, value)
                }
                socket.send(JSON.stringify(['OK', value.id, true, '']))
                for (const [client, active] of relay.clients) {
                    for (const [id, subscription] of active) {
                        if (matchFilters(subscription, value)) client.send(JSON.stringify(['EVENT', id, value]))
                    }
                }
            }
        } catch {
            socket.close(1007)
        }
    })
}

export function startLocalRelay({ host, port, origin }) {
    const relays = new Map(relayPaths.map(path => [path, { clients: new Map(), records: new Map() }]))
    const server = new WebSocketServer({
        host,
        port,
        maxPayload: 64 * 1024,
        verifyClient: ({ origin: clientOrigin, req }) => clientOrigin === origin && relays.has(req.url)
    })

    server.on('connection', (socket, request) => connectClient(socket, request.url, relays.get(request.url), null))
    return server
}

export const phoneRelayPath = '/__multiplayer/relay'

function isKey(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function acceptsPhoneFilter(filter) {
    const { kinds, limit, since } = filter
    if (Array.isArray(kinds) && kinds.length === 1 && kinds[0] === listingKind
        && Object.keys(filter).length === 4 && Number.isSafeInteger(since)
        && since >= Math.floor(Date.now() / 1000) - 2 * ttlSeconds - 10) {
        const tags = filter['#t']
        const ids = filter['#d']
        return limit === 32 && Array.isArray(tags) && tags.length === 1 && tags[0] === roomTag
            || limit === 34 && Array.isArray(ids) && ids.length === 1 && isKey(ids[0])
    }
    if (!Array.isArray(kinds) || kinds.length !== 1 || limit !== 0 || Object.keys(filter).length !== 3) return false

    const targets = kinds[0] === listingKind ? filter['#d'] : kinds[0] === signalKind ? filter['#p'] : undefined
    return Array.isArray(targets) && targets.length === 1 && isKey(targets[0])
}

function acceptsPhoneEvent(event, subscriptions) {
    const { kind, pubkey, created_at, tags, content } = event
    const listing = kind === listingKind
    if (!listing && kind !== signalKind || Object.keys(event).length !== 7 || !isKey(event.id)
        || !isKey(pubkey) || ![...subscriptions.values()].some(([filter]) => filter['#p']?.[0] === pubkey)
        || typeof content !== 'string' || !Array.isArray(tags)
        || tags.some(tag => !Array.isArray(tag) || tag.length !== 2)
        || tags[0][0] !== (listing ? 'd' : 'p') || !isKey(tags[0][1])) return false

    const now = Math.floor(Date.now() / 1000)
    if (listing && tags[2]?.[1] === roomTag) return acceptsRoomListing(event, now)
    if (tags.length !== 2) return false
    const expires = created_at + (listing ? ttlSeconds : signalSeconds)
    return Number.isSafeInteger(created_at) && created_at <= now + 5 && expires > now
        && tags[1][0] === 'expiration' && tags[1][1] === String(expires)
        && (listing ? isKey(content) : content.length <= 32768 && /^[A-Za-z0-9+/]+={0,2}$/.test(content))
}

function connectPhoneClient(socket, relay) {
    const timeout = setTimeout(() => socket.terminate(), 360_000)
    socket.on('close', () => clearTimeout(timeout))

    let messages = 0
    let bytes = 0
    connectClient(socket, phoneRelayPath, relay, (message, subscriptions, size, binary) => {
        bytes += size
        if (binary || ++messages > 64 || bytes > 512 * 1024 || !Array.isArray(message)) return false

        const [type, value, filter] = message
        if (type === 'EVENT') return message.length === 2 && acceptsPhoneEvent(value, subscriptions)
        if (typeof value !== 'string' || value.length > 64) return false
        if (type === 'CLOSE') return message.length === 2
        return type === 'REQ' && message.length === 3 && subscriptions.size < 2 && acceptsPhoneFilter(filter)
    })
}

export function attachPhoneRelay(httpServer, host) {
    const relay = { clients: new Map(), records: new Map() }
    const cleanup = setInterval(() => {
        const now = Math.floor(Date.now() / 1000)
        for (const [key, event] of relay.records) {
            if (event.created_at + ttlSeconds <= now) relay.records.delete(key)
        }
    }, 1000)
    httpServer.on('close', () => clearInterval(cleanup))
    const server = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024, maxFragments: 128 })
    const attempts = new Array()

    httpServer.on('upgrade', (request, socket, head) => {
        if (request.url !== phoneRelayPath) return
        if (request.headers.host !== host || request.headers.origin !== 'https://' + host) {
            socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
            return
        }

        const now = Date.now()
        while (attempts.length && attempts[0] <= now - 60_000) attempts.shift()
        if (relay.clients.size >= 12 || attempts.length >= 64) {
            socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n')
            return
        }

        attempts.push(now)
        server.handleUpgrade(request, socket, head, client => connectPhoneClient(client, relay))
    })
    httpServer.on('close', () => server.close())
}
