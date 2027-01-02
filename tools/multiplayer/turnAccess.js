import { turnEnabled } from '../../src/gameConfig.ts'

export const turnAccessTimeoutMs = 2500
export const turnRateLimitMs = 60000
let rateLimitedUntil = 0
let admissionBlockedUntil = 0
const coturnUrls = [
    'turn:turn.ya-gonka.teadev.ru:3478?transport=udp',
    'turn:turn.ya-gonka.teadev.ru:3478?transport=tcp',
    'turns:turn.ya-gonka.teadev.ru:443?transport=tcp'
]

export function isTurnEnabled() {
    const page = globalThis.location
    return turnEnabled && page?.origin === 'https://ya-gonka.teadev.ru'
        && new URLSearchParams(page.search).get('turn') !== '0'
}

function readCoturnAccess(data, startedAt, tlsOnly) {
    const { urls, username, credential } = data?.iceServers?.[0] ?? {}
    if (data?.provider !== 'coturn' || !Number.isInteger(data.ttl) || data.ttl <= 60 || data.ttl > 3600
        || data.renewalToken !== undefined && (typeof data.renewalToken !== 'string'
            || !/^[0-9]{10}:[0-9a-f]{32}:[0-9a-f]{64}$/.test(data.renewalToken))
        || !Array.isArray(data.iceServers) || data.iceServers.length !== 1
        || !Array.isArray(urls) || !urls.length || urls.some(url => !coturnUrls.includes(url))
        || ![username, credential].every(value => typeof value === 'string' && /^\S+$/.test(value))) {
        return { status: 'invalid' }
    }

    const selectedUrls = tlsOnly ? urls.filter(url => url.startsWith('turns:')) : urls
    if (!selectedUrls.length) return { status: 'invalid' }

    return {
        status: 'ok', iceServers: [{ urls: selectedUrls, username, credential }],
        expiresAt: startedAt + data.ttl * 1000, renewalToken: data.renewalToken
    }
}

export async function loadTurnAccess(signal, tlsOnly = false, renewalToken = '') {
    if (!isTurnEnabled()) return { status: 'disabled' }
    if (signal.aborted) return { status: 'cancelled' }

    if (performance.now() < rateLimitedUntil) {
        return { status: 'http', httpStatus: 429, rateLimited: true, blocked: true }
    }
    if (!renewalToken && performance.now() < admissionBlockedUntil) {
        return { status: 'http', httpStatus: 503, blocked: true }
    }

    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, turnAccessTimeoutMs)
    let status = 'network'
    try {
        const startedAt = Date.now()
        const response = await fetch('https://turn.ya-gonka.teadev.ru/turn-credentials', {
            method: 'POST', mode: 'cors', body: renewalToken || undefined,
            redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer', signal: controller.signal
        })
        if (!response.ok) {
            if (response.status === 429) {
                rateLimitedUntil = performance.now() + turnRateLimitMs
                return { status: 'http', httpStatus: 429, rateLimited: true }
            }
            if (response.status === 503) admissionBlockedUntil = performance.now() + 15000
            return { status: 'http', httpStatus: response.status }
        }

        const raw = await response.text()
        controller.signal.throwIfAborted()
        status = 'invalid'
        const data = JSON.parse(raw)
        return readCoturnAccess(data, startedAt, tlsOnly)
    } catch {
        if (signal.aborted) return { status: 'cancelled' }
        if (controller.signal.aborted) return { status: 'timeout' }
        return { status }
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}
