import { readTurnixCredentials, turnixTimestamp, turnixTtlSeconds } from '../turn-probe/turnix.js'

const loadingTimeoutMs = 2500
const expiryMarginMs = 60000

export function isTurnEnabled() {
    const page = globalThis.location
    if (!page || new URLSearchParams(page.search).get('turn') === '0') return false

    return page.protocol === 'https:'
        || page.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)
}

function readAccess(data) {
    if (data?.unavailable === 'quota' || data?.unavailable === 'plan') return { status: data.unavailable }

    const expiresAt = turnixTimestamp(data?.expiresAt)
    const remainingMs = expiresAt - Date.now()
    if (remainingMs <= expiryMarginMs) return { status: 'expired' }
    if (!Number.isFinite(remainingMs) || remainingMs > turnixTtlSeconds * 1000 + expiryMarginMs) {
        return { status: 'invalid' }
    }

    const { iceServers } = readTurnixCredentials(data)
    return { status: 'ok', iceServers, expiresAt }
}

export async function loadTurnAccess(signal) {
    if (!isTurnEnabled()) return { status: 'disabled' }
    if (signal.aborted) return { status: 'cancelled' }

    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, loadingTimeoutMs)
    let status = 'network'
    try {
        const response = await fetch(new URL('turn.json', location.href), {
            mode: 'same-origin', redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer', signal: controller.signal
        })
        if (!response.ok) return { status: 'http' }

        const raw = await response.text()
        controller.signal.throwIfAborted()
        status = 'invalid'
        return readAccess(JSON.parse(raw))
    } catch {
        if (signal.aborted) return { status: 'cancelled' }
        if (controller.signal.aborted) return { status: 'timeout' }
        return { status }
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}
