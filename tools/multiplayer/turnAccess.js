import { readTurnixCredentials, turnixTimestamp, turnixTtlSeconds } from '../turn-probe/turnix.js'

export const turnAccessTimeoutMs = 2500
const expiryMarginMs = 60000

export function isTurnEnabled() {
    if (import.meta.env?.VITE_TURN_PROVIDER !== 'turnix') return false
    const page = globalThis.location
    if (!page || new URLSearchParams(page.search).get('turn') === '0') return false
    return page.protocol === 'https:'
        || page.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)
}

function readAccess(data, tlsOnly) {
    if (data?.unavailable === 'quota' || data?.unavailable === 'plan') return { status: data.unavailable }

    const expiresAt = turnixTimestamp(data?.expiresAt)
    const remainingMs = expiresAt - Date.now()
    if (remainingMs <= expiryMarginMs) return { status: 'expired' }
    if (!Number.isFinite(remainingMs) || remainingMs > turnixTtlSeconds * 1000 + expiryMarginMs) {
        return { status: 'invalid' }
    }

    const { iceServers } = readTurnixCredentials(data)
    if (tlsOnly) {
        const [server] = iceServers
        server.urls = server.urls.filter(url => url.startsWith('turns:'))
        if (!server.urls.length) return { status: 'invalid' }
    }
    return { status: 'ok', iceServers, expiresAt }
}

export async function loadTurnAccess(signal, tlsOnly = false) {
    if (!isTurnEnabled()) return { status: 'disabled' }
    if (signal.aborted) return { status: 'cancelled' }

    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, turnAccessTimeoutMs)
    let status = 'network'
    try {
        const url = new URL('turn.json', location.href)
        const response = await fetch(url, {
            mode: 'same-origin', redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer', signal: controller.signal
        })
        if (!response.ok) {
            return { status: 'http', httpStatus: response.status }
        }

        const raw = await response.text()
        controller.signal.throwIfAborted()
        status = 'invalid'
        const data = JSON.parse(raw)
        return readAccess(data, tlsOnly)
    } catch {
        if (signal.aborted) return { status: 'cancelled' }
        if (controller.signal.aborted) return { status: 'timeout' }
        return { status }
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}
