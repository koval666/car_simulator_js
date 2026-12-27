export function relayFailure(reason) {
    if (typeof reason !== 'string') return 'error'
    if (reason === 'publish timed out') return 'timeout'
    return /^(blocked|restricted|rate-limited):/.exec(reason)?.[1] ?? 'error'
}

async function reportResult(address, operation, onRelay, run) {
    const url = address.url ?? address
    const started = performance.now()
    try {
        const value = await run()
        const ms = Math.round(performance.now() - started)
        onRelay?.({
            url, operation, ok: true, result: 'ok', ms,
            eventIds: operation === 'search' ? new Set(value.map(event => event.id)) : undefined,
        })
        return value
    } catch (error) {
        const ms = Math.round(performance.now() - started)
        const result = error?.relayResult ?? relayFailure(error?.message)
        onRelay?.({ url, operation, ok: false, result, ms })
        throw error
    }
}

export async function collectListings(addresses, read, onRelay) {
    const responses = await Promise.allSettled(addresses.map(address =>
        reportResult(address, 'search', onRelay, () => read(address))))
    const complete = responses.filter(result => result.status === 'fulfilled')
    if (!complete.length) throw responses.find(result => result.status === 'rejected').reason

    const events = new Map()
    for (const { value } of complete) {
        for (const event of value) events.set(event.id, event)
    }
    return [...events.values()]
}

async function firstSuccess(attempts) {
    try {
        return await Promise.any(attempts)
    } catch (error) {
        throw error.errors[0]
    }
}

export async function openRelayPool(addresses, start, { signal, onRelay, onDisconnect }) {
    signal?.throwIfAborted()
    const lifetime = new AbortController()
    const active = new Set()

    function close() {
        signal?.removeEventListener('abort', close)
        lifetime.abort()
        active.clear()
    }

    function report(result) {
        if (!lifetime.signal.aborted) onRelay?.(result)
    }

    async function open(address) {
        const relay = await start(address, lifetime.signal, disconnected)
        lifetime.signal.throwIfAborted()
        if (!relay.connected || !relay.openSubs.size) throw new Error('Подписка Nostr прервана')
        active.add(relay)
        return relay

        function disconnected(connection) {
            if (!active.delete(connection) || lifetime.signal.aborted) return
            report({ url: address.url ?? address, operation: 'disconnect', ok: false })
            const connected = connection.connected
            if (connected) connection.close()
            if (!active.size) onDisconnect?.(connected)
        }
    }

    signal?.addEventListener('abort', close, { once: true })
    const subscriptions = addresses.map(address => reportResult(address, 'subscribe', report, () => open(address)))

    async function publish(event, operation, waitForAll) {
        const attempts = subscriptions.map(async (subscription, index) => {
            const relay = await subscription
            if (!active.has(relay)) throw new Error('Подписка Nostr прервана')
            return reportResult(addresses[index], operation, report, () => relay.publish(event))
        })
        if (waitForAll) await Promise.allSettled(attempts)
        return firstSuccess(attempts)
    }

    try {
        const first = await firstSuccess(subscriptions)
        lifetime.signal.throwIfAborted()
        return {
            first,
            get connected() { return active.size > 0 },
            publish,
            close
        }
    } catch (error) {
        close()
        throw error
    }
}
