import { requestTurnstile, setTurnConfirmationRequired } from '../../src/ui/turnstile'
import { loadTurnAccess, pilotInvitation, turnstileSiteKey, usesTurnstile, workerOrigin } from './turnAccess.js'

const lifetimeMs = 2 * 60 * 60 * 1000
const refreshMarginMs = 15 * 60 * 1000
const storageKey = 'cloudflareTurnSession:' + workerOrigin + ':' + import.meta.env?.VITE_TURN_ACCESS_MODE
const retryMs = 60000
export const backgroundCheckMs = 15000
export const interactiveCheckMs = 100000

type AccessMetric = (status: string) => void
type Session = { session: string, sessionId: string, expiresAt: number }
type Check = {
    controller: AbortController
    consumers: number
    result: Promise<boolean>
}

const active = new Set<AccessMetric>()
let current: Session | undefined
let pending: Check | undefined
let maintenance: AbortController | undefined
let timer: number
let retryAt = 0
let interactionRequired = false

function validSession(value: Session | undefined): value is Session {
    return typeof value?.session === 'string' && /^[\w-]{43}$/.test(value.session)
        && typeof value.sessionId === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.sessionId)
        && Number.isSafeInteger(value.expiresAt)
        && value.expiresAt > Date.now() - refreshMarginMs && value.expiresAt <= Date.now() + lifetimeMs
}

function readSession() {
    if (!current) {
        try {
            const value = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
            if (validSession(value)) current = value
        } catch {}
    }
    return validSession(current) ? current : undefined
}

function saveSession(value?: Session) {
    current = value
    try {
        if (value) sessionStorage.setItem(storageKey, JSON.stringify(value))
        else sessionStorage.removeItem(storageKey)
    } catch {}
}

async function exchangeToken(token: string, signal: AbortSignal) {
    const previous = readSession()
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (previous) headers.set('Authorization', 'Bearer ' + previous.session)
    const requestedAt = Date.now()
    const response = await fetch(new URL('/turn-session', workerOrigin), {
        method: 'POST', mode: 'cors', redirect: 'error', credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', signal, headers,
        body: JSON.stringify({ token, invitation: pilotInvitation() })
    })
    signal.throwIfAborted()
    if (response.status === 401 && previous === current) saveSession()
    if (response.status !== 200) return false
    const data = await response.json()
    signal.throwIfAborted()
    const lifetime = Date.parse(data.expiresAt) - Date.parse(data.serverTime)
    const next = { session: data.session, sessionId: data.sessionId, expiresAt: requestedAt + lifetime }
    if (!validSession(next) || lifetime > lifetimeMs || next.expiresAt <= Date.now() + refreshMarginMs
        || previous && (previous.session !== next.session || previous.sessionId !== next.sessionId)) return false
    saveSession(next)
    return true
}

async function verify(interactive: boolean, access: AccessMetric, controller: AbortController) {
    const { signal } = controller
    let manual = false
    const timeout = window.setTimeout(() => controller.abort(), interactive ? interactiveCheckMs : backgroundCheckMs)
    let exchangeTimeout: number | undefined
    try {
        const token = await requestTurnstile({
            sitekey: turnstileSiteKey, action: 'turn', signal, interactive,
            onInteractive: () => { manual = true },
        })
        signal.throwIfAborted()
        exchangeTimeout = window.setTimeout(() => controller.abort(), 7000)
        if (await exchangeToken(token, signal)) {
            interactionRequired = false
            retryAt = 0
            access(manual ? 'tsManual' : 'tsAuto')
            setTurnConfirmationRequired(undefined)
            return true
        }
    } catch (error) {
        if (signal.aborted && (pending?.controller !== controller || !pending.consumers)) return false
        if (error instanceof Error && error.name === 'InteractionRequiredError') {
            access('tsRequired')
            if (active.size) {
                interactionRequired = true
                setTurnConfirmationRequired(confirm)
            } else retryAt = Date.now() + retryMs
            return false
        }
    } finally {
        clearTimeout(timeout)
        clearTimeout(exchangeTimeout)
    }
    access('tsFail')
    retryAt = Date.now() + retryMs
    return false
}

async function requestSession(signal: AbortSignal, interactive: boolean, access: AccessMetric) {
    if (signal.aborted || !interactive && (interactionRequired || Date.now() < retryAt)) return false
    if (!pending || pending.controller.signal.aborted) {
        const controller = new AbortController()
        pending = { controller, consumers: 0, result: verify(interactive, access, controller) }
        void pending.result.finally(() => {
            if (pending?.controller !== controller) return
            pending = undefined
            schedule()
        })
    }
    const check = pending
    check.consumers++
    function release() {
        check.consumers--
        if (!check.consumers) check.controller.abort()
    }
    signal.addEventListener('abort', release, { once: true })
    try {
        return await check.result
    } finally {
        signal.removeEventListener('abort', release)
        if (!signal.aborted) release()
    }
}

function confirm(signal: AbortSignal) {
    const access = active.values().next().value
    return access ? requestSession(signal, true, access) : Promise.resolve(false)
}

function schedule() {
    clearTimeout(timer)
    if (!maintenance || interactionRequired || pending) return
    const due = (readSession()?.expiresAt ?? 0) - refreshMarginMs
    timer = window.setTimeout(() => {
        const access = active.values().next().value
        if (access && maintenance) void requestSession(maintenance.signal, false, access)
    }, Math.max(0, Math.max(due, retryAt) - Date.now()))
}

export function maintainTurnSession(access: AccessMetric) {
    if (!usesTurnstile()) return
    active.add(access)
    if (!maintenance) {
        maintenance = new AbortController()
        if (interactionRequired) setTurnConfirmationRequired(confirm)
        else schedule()
    }
    return () => {
        active.delete(access)
        if (active.size) return
        clearTimeout(timer)
        maintenance?.abort()
        maintenance = undefined
        interactionRequired = false
        setTurnConfirmationRequired(undefined)
    }
}

export async function requestRelay(signal: AbortSignal,
    route: { tlsOnly: boolean, renewable: boolean },
    access: AccessMetric,
    interactive = false,
    renewalId?: string) {

    let session: Session | undefined
    if (usesTurnstile()) {
        session = readSession()
        if (session && session.expiresAt > Date.now()) access('tsReuse')
        else {
            await requestSession(signal, interactive, access)
            if (signal.aborted) return { status: 'cancelled' }
            session = readSession()
            if (!session || session.expiresAt <= Date.now()) return { status: 'admission' }
        }
    }
    const result = await loadTurnAccess(signal, route.tlsOnly, route.renewable, renewalId, session?.session)
    if (session && result.status === 'http' && result.httpStatus === 401 && session === current) {
        saveSession()
        schedule()
    }
    return result
}
