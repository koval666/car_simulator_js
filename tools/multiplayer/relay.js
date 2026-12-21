import { matchFilters } from 'nostr-tools/filter'
import { verifyEvent } from 'nostr-tools/pure'
import { WebSocketServer } from 'ws'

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

function connectClient(socket, path, relay) {
    const subscriptions = new Map()
    relay.clients.set(socket, subscriptions)
    socket.on('close', () => relay.clients.delete(socket))
    socket.on('error', () => socket.terminate())

    socket.on('message', bytes => {
        try {
            const [type, value, ...filters] = JSON.parse(bytes.toString())
            if (type === 'CLOSE') {
                subscriptions.delete(value)
            } else if (type === 'REQ') {
                if (path === '/offline') {
                    socket.send(JSON.stringify(['CLOSED', value, 'error: offline']))
                    return
                }

                subscriptions.set(value, filters)
                for (const event of relay.records.values()) {
                    if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', value, event]))
                }
                socket.send(JSON.stringify(['EOSE', value]))
            } else if (type === 'EVENT') {
                if (path === '/reject' || !verifyEvent(value)) {
                    const reason = path === '/reject' ? 'blocked: read only' : 'invalid: signature'
                    socket.send(JSON.stringify(['OK', value.id, false, reason]))
                    return
                }

                rememberAnnouncement(relay.records, value)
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

    server.on('connection', (socket, request) => connectClient(socket, request.url, relays.get(request.url)))
    return server
}
