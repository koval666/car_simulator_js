import { readTurnixCredentials, turnixTimestamp, turnixTtlSeconds } from '../turn-probe/turnix.js'

const loadingTimeoutMs = 2500
const expiryMarginMs = 60000
const cloudflareTtlMs = 900000
const accessMode = import.meta.env?.VITE_TURN_ACCESS_MODE
export const turnstileSiteKey = import.meta.env?.VITE_TURNSTILE_SITE_KEY
export const workerOrigin = import.meta.env?.VITE_TURN_WORKER_ORIGIN
const cloudflareUrls = [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turn:turn.cloudflare.com:3478?transport=tcp',
    'turns:turn.cloudflare.com:443?transport=tcp',
]

function invitation() {
    try {
        const token = sessionStorage.getItem('cloudflareTurnInvite')
        if (typeof token === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(token)) return token
    } catch {}
}

export function usesCloudflareTurn() {
    if (!workerOrigin || !URL.canParse(workerOrigin)) return false
    const url = new URL(workerOrigin)
    if (url.origin !== workerOrigin || url.protocol !== 'https:') return false
    if (!accessMode) return !!invitation()
    return !!turnstileSiteKey && (accessMode === 'public' || accessMode === 'pilot' && !!invitation())
}

export function usesTurnstile() {
    return !!accessMode && usesCloudflareTurn()
}

export function pilotInvitation() {
    if (accessMode === 'pilot') return invitation()
}

export function isTurnEnabled() {
    const page = globalThis.location
    if (!page || new URLSearchParams(page.search).get('turn') === '0') return false

    if ((workerOrigin || accessMode) && !usesCloudflareTurn()) return false
    return page.protocol === 'https:'
        || page.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)
}

function readCloudflareAccess(data, tlsOnly, requestedAt) {
    let expiresAt = turnixTimestamp(data?.expiresAt)
    const renewalId = data?.renewalId
    if (renewalId !== undefined) {
        const lifetime = expiresAt - turnixTimestamp(data.serverTime)
        if (typeof renewalId !== 'string'
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(renewalId)
            || !Number.isFinite(lifetime) || lifetime <= 0 || lifetime > cloudflareTtlMs) {
            return { status: 'invalid' }
        }
        expiresAt = requestedAt + lifetime
    }

    const remaining = expiresAt - Date.now()
    if (remaining <= expiryMarginMs) return { status: 'expired' }
    const { urls, username, credential } = data?.iceServers?.[0] ?? {}
    if (!Number.isFinite(remaining) || remaining > cloudflareTtlMs + expiryMarginMs
        || data?.provider !== 'cloudflare' || !Array.isArray(data.iceServers) || data.iceServers.length !== 1
        || !Array.isArray(urls) || urls.length > cloudflareUrls.length || !urls.every(url => cloudflareUrls.includes(url))
        || ![username, credential].every(value => typeof value === 'string' && /^[!-~]{1,1024}$/.test(value))) {
        return { status: 'invalid' }
    }
    const routes = cloudflareUrls.filter(url => urls.includes(url) && (!tlsOnly || url.startsWith('turns:')))
    if (!routes.length) return { status: 'invalid' }
    return { status: 'ok', iceServers: [{ urls: routes, username, credential }], expiresAt, renewalId }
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

function cloudflareRequest(renewable, renewalId, session) {
    const headers = { Authorization: 'Bearer ' + (accessMode ? session : invitation()) }
    if (renewable) {
        headers.Accept = 'application/json; renewal=1'
        if (renewalId) headers['X-Turn-Renewal'] = renewalId
    }
    return { method: 'POST', mode: 'cors', headers }
}

export async function loadTurnAccess(signal,
    tlsOnly = false,
    renewable = false,
    renewalId = undefined,
    session = undefined) {

    if (!isTurnEnabled() || accessMode && !session) return { status: 'disabled' }
    if (signal.aborted) return { status: 'cancelled' }

    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, loadingTimeoutMs)
    let status = 'network'
    try {
        const url = workerOrigin ? new URL('/turn-credentials', workerOrigin) : new URL('turn.json', location.href)
        const request = workerOrigin ? cloudflareRequest(renewable, renewalId, session) : { mode: 'same-origin' }
        const requestedAt = Date.now()
        const response = await fetch(url, {
            ...request, redirect: 'error', credentials: 'omit', cache: 'no-store',
            referrerPolicy: 'no-referrer', signal: controller.signal
        })
        if (!response.ok || workerOrigin && response.status !== 200) {
            return { status: 'http', httpStatus: response.status }
        }

        const raw = await response.text()
        controller.signal.throwIfAborted()
        status = 'invalid'
        const data = JSON.parse(raw)
        return workerOrigin ? readCloudflareAccess(data, tlsOnly, requestedAt) : readAccess(data)
    } catch {
        if (signal.aborted) return { status: 'cancelled' }
        if (controller.signal.aborted) return { status: 'timeout' }
        return { status }
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}
