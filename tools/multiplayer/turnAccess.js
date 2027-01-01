import { readTurnixCredentials, turnixTimestamp, turnixTtlSeconds } from '../turn-probe/turnix.js'

export const turnAccessTimeoutMs = 2500
const expiryMarginMs = 60000
const provider = import.meta.env?.VITE_TURN_PROVIDER
let retryAt = 0
let retryStatus
const coturnUrls = [
    'turn:turn.ya-gonka.teadev.ru:3478?transport=udp',
    'turn:turn.ya-gonka.teadev.ru:3478?transport=tcp',
    'turns:turn.ya-gonka.teadev.ru:443?transport=tcp'
]

export function isTurnEnabled() {
    const page = globalThis.location
    if (!page || new URLSearchParams(page.search).get('turn') === '0') return false
    if (provider === 'coturn') return page.origin === 'https://ya-gonka.teadev.ru'
    if (provider !== 'turnix') return false
    return page.protocol === 'https:'
        || page.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)
}

function readCoturnAccess(data, startedAt) {
    const { urls, username, credential } = data?.iceServers?.[0] ?? {}
    if (data?.provider !== 'coturn' || !Number.isInteger(data.ttl) || data.ttl <= 60 || data.ttl > 3600
        || data.renewalToken !== undefined && (typeof data.renewalToken !== 'string'
            || !/^[0-9]{10}:[0-9a-f]{32}:[0-9a-f]{64}$/.test(data.renewalToken))
        || !Array.isArray(data.iceServers) || data.iceServers.length !== 1
        || !Array.isArray(urls) || !urls.length || urls.some(url => !coturnUrls.includes(url))
        || ![username, credential].every(value => typeof value === 'string' && /^\S+$/.test(value))) {
        return { status: 'invalid' }
    }
    return {
        status: 'ok', iceServers: [{ urls, username, credential }],
        expiresAt: startedAt + data.ttl * 1000, renewalToken: data.renewalToken
    }
}

function readTurnixAccess(data) {
    if (data?.unavailable === 'quota' || data?.unavailable === 'plan') return { status: data.unavailable }

    const expiresAt = turnixTimestamp(data?.expiresAt)
    const remainingMs = expiresAt - Date.now()
    if (remainingMs <= expiryMarginMs) return { status: 'expired' }
    if (!Number.isFinite(remainingMs) || remainingMs > turnixTtlSeconds * 1000 + expiryMarginMs) {
        return { status: 'invalid' }
    }

    const { iceServers } = readTurnixCredentials(data)
    return { status: 'ok', iceServers, expiresAt, renewalToken: undefined }
}

function readAccess(data, startedAt, tlsOnly) {
    const access = provider === 'coturn' ? readCoturnAccess(data, startedAt) : readTurnixAccess(data)
    if (tlsOnly && access.status === 'ok') {
        const [server] = access.iceServers
        server.urls = server.urls.filter(url => url.startsWith('turns:'))
        if (!server.urls.length) return { status: 'invalid' }
    }
    return access
}

export async function loadTurnAccess(signal, tlsOnly = false, renewalToken = '') {
    if (!isTurnEnabled()) return { status: 'disabled' }
    if (signal.aborted) return { status: 'cancelled' }

    const coturn = provider === 'coturn'
    if (coturn && !renewalToken && performance.now() < retryAt) return { status: 'http', httpStatus: retryStatus }

    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, turnAccessTimeoutMs)
    let status = 'network'
    try {
        const startedAt = Date.now()
        const url = coturn ? 'https://turn.ya-gonka.teadev.ru/turn-credentials' : new URL('turn.json', location.href)
        const response = await fetch(url, {
            method: coturn ? 'POST' : 'GET', mode: coturn ? 'cors' : 'same-origin',
            body: coturn && renewalToken || undefined,
            redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer', signal: controller.signal
        })
        if (!response.ok) {
            if (coturn && (response.status === 429 || response.status === 503)) {
                const delay = response.status === 429 ? 60000 : 15000
                const until = performance.now() + delay
                if (until > retryAt) {
                    retryStatus = response.status
                    retryAt = until
                }
            }
            return { status: 'http', httpStatus: response.status }
        }

        const raw = await response.text()
        controller.signal.throwIfAborted()
        status = 'invalid'
        const data = JSON.parse(raw)
        return readAccess(data, startedAt, tlsOnly)
    } catch {
        if (signal.aborted) return { status: 'cancelled' }
        if (controller.signal.aborted) return { status: 'timeout' }
        return { status }
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}
