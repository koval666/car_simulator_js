import { readIceCandidate } from './nostr.js'
import { createTrickleIce } from './trickleIce.js'
import { loadTurnAccess } from './turnAccess.js'
import type { TurnRoute } from './grTurn'

const renewalMarginMs = 180000
const renewalJitterMs = 30000
const legacyMarginMs = 60000
const legacyMaxRemainingMs = 300000 + legacyMarginMs
const peerToleranceMs = 15000
const restartTimeoutMs = 20000

type RenewalOptions = {
    role: 'host' | 'guest'
    pc: RTCPeerConnection
    route: TurnRoute
    access(status: string): void
    onRenewal?(applied: boolean): void
    send(message: object): boolean
    fail(reason: string): void
}

type RenewalMessage = {
    action: string
    round: number
    candidate?: unknown
    description?: RTCSessionDescriptionInit
}

export function createTurnRenewal({ role, pc, route, access, onRenewal, send, fail }: RenewalOptions) {
    let expiresAt = route.expiresAt
    let nextExpiry: number | undefined
    let expiryTimer: number
    let dueTimer: number
    let acceptRenewalAt = 0
    let restartTimer: number
    let round = 0
    let closed = false
    let phase: 'idle' | 'loading' | 'ready' | 'exchanging' | 'offered' | 'confirming' = 'idle'
    let remoteReady = false
    let controller: AbortController | undefined
    let ice: ReturnType<typeof createTrickleIce> | undefined
    let started = performance.now()

    function close(dropped = false) {
        if (closed) return
        closed = true
        if (dropped && role === 'host' && phase !== 'idle') onRenewal?.(false)
        clearTimeout(expiryTimer)
        clearTimeout(dueTimer)
        clearTimeout(restartTimer)
        controller?.abort()
    }

    function failed() {
        if (!closed) fail('Не удалось продлить доступ TURN')
    }

    function transmit(action: string, payload?: object) {
        if (!closed) send({ type: 'turnRenewal', round, action, ...payload })
    }

    function schedule() {
        clearTimeout(expiryTimer)
        clearTimeout(dueTimer)
        if (expiresAt === undefined) return
        const left = expiresAt - Date.now()
        expiryTimer = window.setTimeout(failed, Math.max(0, left))
        if (!route.renewable) return

        const legacy = left <= legacyMaxRemainingMs
        const margin = legacy ? legacyMarginMs : renewalMarginMs + (2 * Math.random() - 1) * renewalJitterMs
        const earliestMargin = legacy ? legacyMarginMs : renewalMarginMs + renewalJitterMs
        acceptRenewalAt = expiresAt - earliestMargin - peerToleranceMs

        dueTimer = window.setTimeout(() => {
            if (phase !== 'idle') return
            if (role === 'guest') void start()
            else transmit('due')
        }, Math.max(0, left - margin))
    }

    function finish() {
        clearTimeout(restartTimer)
        phase = 'idle'
        expiresAt = nextExpiry
        schedule()
    }

    async function describe() {
        phase = 'exchanging'
        if (role === 'guest') pc.restartIce()
        const description = await ice!.prepareDescription(role)
        if (closed) return
        phase = role === 'guest' ? 'offered' : 'confirming'
        transmit('description', { description })
        ice!.sendCandidates()
    }

    async function start() {
        if (closed || phase !== 'idle') return
        if (expiresAt !== undefined && expiresAt <= Date.now()) return failed()
        clearTimeout(dueTimer)
        started = performance.now()
        round++
        phase = 'loading'
        remoteReady = false
        nextExpiry = undefined
        controller?.abort()
        controller = new AbortController()
        const { signal } = controller
        restartTimer = window.setTimeout(failed, restartTimeoutMs)
        ice = createTrickleIce(signal, (candidate: RTCIceCandidateInit) => transmit('candidate', { candidate }), failed)
        ice.selectPeer(pc, 'peer', round)
        if (role === 'guest') transmit('request')
        try {
            if (expiresAt !== undefined) {
                const result = await loadTurnAccess(signal, route.tlsOnly)
                if (signal.aborted) return
                access(result.status)
                if (result.status !== 'ok' || result.expiresAt <= expiresAt) return failed()
                pc.setConfiguration({ ...pc.getConfiguration(), iceServers: result.iceServers, iceTransportPolicy: 'relay' })
                nextExpiry = result.expiresAt
            }
            phase = 'ready'
            if (role === 'host') transmit('ready')
            else if (remoteReady) await describe()
        } catch {
            failed()
        }
    }

    async function apply(description: RTCSessionDescriptionInit) {
        phase = 'exchanging'
        const fragment = (sdp?: string) => sdp?.match(/^a=ice-ufrag:(\S+)/m)?.[1]
        if (!fragment(description.sdp) || fragment(description.sdp) === fragment(pc.remoteDescription?.sdp)) return failed()
        await ice!.applyDescription(description)
        if (closed) return
        if (role === 'host') {
            await describe()
        } else {
            transmit('applied')
            finish()
        }
    }

    async function receive({ action, round: id, description, candidate }: RenewalMessage) {
        if (closed || !route.renewable) return
        if (phase === 'idle' && (role === 'guest' && action === 'due' && id === round
            || role === 'host' && action === 'request' && id === round + 1)) {
            if (performance.now() - started < 30000 || Date.now() < acceptRenewalAt) return
            return start()
        }
        if (id !== round || !ice) return
        try {
            if (action === 'candidate') {
                const value = readIceCandidate(candidate)
                if (value) ice.receive('peer', { candidate: value, attempt: round })
            } else if (action === 'ready' && role === 'guest') {
                remoteReady = true
                if (phase === 'ready') await describe()
            } else if (action === 'description' && description && typeof description.sdp === 'string'
                && (role === 'host' && phase === 'ready' && description.type === 'offer'
                    || role === 'guest' && phase === 'offered' && description.type === 'answer')) {
                await apply({ type: description.type, sdp: description.sdp })
            } else if (action === 'applied' && role === 'host' && phase === 'confirming') {
                onRenewal?.(true)
                finish()
            }
        } catch {
            failed()
        }
    }

    schedule()
    return { receive, close }
}
