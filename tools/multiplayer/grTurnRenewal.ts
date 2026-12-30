import { readIceCandidate } from './nostr.js'
import { createEndpoint } from './rtcLink.js'
import { createTrickleIce } from './trickleIce.js'
import { backgroundCheckMs, maintainTurnSession, requestRelay } from './turnAdmission'
import type { ChannelTraffic, Endpoint } from './grChannel'
import type { TurnRoute } from './grTurn'

const renewalMarginMs = 180000
const renewalJitterMs = 30000
const legacyMarginMs = 60000
const legacyMaxRemainingMs = 300000 + legacyMarginMs
const peerToleranceMs = 15000
const attemptTimeoutMs = 20000
const retryDelayMs = 5000
export const snapshotProbe = 'turnProbe'

type RenewalOptions = {
    role: 'host' | 'guest'
    route: TurnRoute
    stun: RTCIceServer[]
    traffic?: ChannelTraffic
    access(status: string): void
    onRenewal?(applied: boolean): void
    send(message: object): boolean
    pause(): void
    replace(next: Endpoint): boolean
    dispose(endpoint: Endpoint): void
    fail(reason: string): void
}

type RenewalMessage = {
    action: string
    round: number
    candidate?: unknown
    description?: RTCSessionDescriptionInit
}

type Attempt = {
    controller: AbortController
    ice: ReturnType<typeof createTrickleIce>
    phase: 'waiting' | 'loading' | 'ready' | 'exchanging' | 'offered' | 'checking' | 'verified' | 'barrier' | 'committing'
    remoteReady?: boolean
    remoteFailure?: 'retry' | 'stop'
    endpoint?: Endpoint
    expiresAt?: number
    renewalId?: string
    probeTimer?: number
}

export function createTurnRenewal(options: RenewalOptions) {
    const { role, route, traffic, access, onRenewal, send, fail } = options
    const attemptLimit = attemptTimeoutMs + (route.admission ? 2 * backgroundCheckMs : 0)
    let stopMaintenance: (() => void) | undefined
    let expiresAt = route.expiresAt
    let renewalId = route.renewalId
    let expiryTimer: number
    let dueTimer: number
    let acceptRenewalAt = 0
    let attemptTimer: number
    let round = 0
    let attempts = 0
    let blocked = false
    let closed = false
    let current: Attempt | undefined
    let started = performance.now()

    function retire() {
        clearTimeout(attemptTimer)
        const attempt = current
        current = undefined
        if (!attempt) return
        clearInterval(attempt.probeTimer)
        attempt.controller.abort()
        if (attempt.endpoint) options.dispose(attempt.endpoint)
    }

    function close(dropped = false) {
        if (closed) return
        closed = true
        stopMaintenance?.()
        if (dropped && role === 'host' && attempts && !blocked) onRenewal?.(false)
        clearTimeout(expiryTimer)
        clearTimeout(dueTimer)
        retire()
    }

    function failed() {
        if (!closed) fail('Не удалось продлить доступ TURN')
    }

    function transmit(action: string, payload?: object) {
        return !closed && send({ type: 'turnRenewal', round, action, ...payload })
    }

    function schedule() {
        clearTimeout(expiryTimer)
        clearTimeout(dueTimer)
        if (expiresAt === undefined) {
            stopMaintenance?.()
            stopMaintenance = undefined
            acceptRenewalAt = 0
            return
        }
        stopMaintenance ??= maintainTurnSession(access)
        const left = expiresAt - Date.now()
        expiryTimer = window.setTimeout(failed, Math.max(0, left))
        if (!route.renewable) return

        const legacy = left <= legacyMaxRemainingMs
        const margin = legacy ? legacyMarginMs : renewalMarginMs + (2 * Math.random() - 1) * renewalJitterMs
        const earliestMargin = legacy ? legacyMarginMs : renewalMarginMs + renewalJitterMs
        acceptRenewalAt = expiresAt - earliestMargin - peerToleranceMs

        dueTimer = window.setTimeout(() => {
            if (attempts) return
            if (role === 'guest') void start()
            else transmit('due')
        }, Math.max(0, left - margin))
    }

    function defer(retry: boolean, notify = true) {
        if (closed || blocked) return
        if (current?.phase === 'barrier' || current?.phase === 'committing') return failed()
        retire()
        clearTimeout(dueTimer)
        const left = expiresAt === undefined ? Infinity : expiresAt - Date.now()
        const repeat = retry && attempts < 2 && left > retryDelayMs + attemptLimit
        if ((notify || retry && !repeat) && !transmit(repeat ? 'retry' : 'stop')) return
        if (!repeat) {
            blocked = true
            if (role === 'host') onRenewal?.(false)
        } else if (role === 'guest') {
            dueTimer = window.setTimeout(start, retryDelayMs)
        }
    }

    function finish(attempt: Attempt) {
        if (expiresAt !== undefined && expiresAt <= Date.now()) return failed()
        const next = attempt.endpoint!
        attempt.endpoint = undefined
        retire()
        if (!options.replace(next)) return
        attempts = 0
        expiresAt = attempt.expiresAt
        renewalId = attempt.renewalId
        schedule()
        if (role === 'host') onRenewal?.(true)
    }

    function sendControl(attempt: Attempt, data: string) {
        if (current !== attempt) return false
        const { events, snapshots } = attempt.endpoint!
        try {
            const channel = data === snapshotProbe ? snapshots : events
            channel.send(data)
            if (traffic) traffic.sentBytes += data.length
            return true
        } catch {
            defer(true)
            return false
        }
    }

    function barrier(attempt: Attempt) {
        attempt.ice.stop()
        attempt.phase = 'barrier'
        if (transmit('barrier')) options.pause()
    }

    function verifyChannels(attempt: Attempt) {
        const { pc, events, snapshots } = attempt.endpoint!
        let probing = false
        let eventReceived = false
        let snapshotReceived = false
        let acknowledged = false
        let sentAck = false

        function confirm() {
            if (!probing || !eventReceived || !snapshotReceived || attempt.phase !== 'checking') return
            if (!sentAck) {
                if (!sendControl(attempt, 'ack')) return
                sentAck = true
            }
            if (!acknowledged) return
            attempt.phase = 'verified'
            if (role === 'host') sendControl(attempt, 'verified')
        }

        function open() {
            if (probing || events.readyState !== 'open' || snapshots.readyState !== 'open') return
            probing = true
            if (!sendControl(attempt, 'probe') || !sendControl(attempt, snapshotProbe)) return
            attempt.probeTimer = window.setInterval(() => sendControl(attempt, snapshotProbe), 250)
            confirm()
        }

        function lost() {
            if (current === attempt) defer(true)
        }

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed') lost()
        }
        for (const channel of [events, snapshots]) {
            channel.onopen = open
            channel.onclose = channel.onerror = lost
        }
        snapshots.onmessage = ({ data }) => {
            if (current !== attempt || data !== snapshotProbe) return
            if (traffic) traffic.receivedBytes += data.length
            snapshotReceived = true
            confirm()
        }
        events.onmessage = ({ data }) => {
            if (current !== attempt) return
            if (typeof data !== 'string' || data.length > 8) return failed()
            if (traffic) traffic.receivedBytes += data.length
            if (data === 'probe') eventReceived = true
            else if (data === 'ack' && probing) {
                acknowledged = true
                clearInterval(attempt.probeTimer)
            } else if (role === 'guest' && data === 'verified' && attempt.phase === 'verified') {
                return barrier(attempt)
            } else if (role === 'host' && data === 'commit' && attempt.phase === 'barrier') {
                if (sendControl(attempt, 'done')) finish(attempt)
                return
            } else if (role === 'guest' && data === 'done' && attempt.phase === 'committing') {
                return finish(attempt)
            } else return failed()
            confirm()
        }
    }

    async function describe(attempt: Attempt) {
        attempt.phase = 'exchanging'
        const description = await attempt.ice.prepareDescription(role)
        if (current !== attempt) return
        attempt.phase = role === 'guest' ? 'offered' : 'checking'
        if (transmit('description', { description })) attempt.ice.sendCandidates()
    }

    function start() {
        if (closed || current || blocked) return
        if (expiresAt !== undefined && expiresAt <= Date.now()) return failed()
        clearTimeout(dueTimer)
        started = performance.now()
        round++
        attempts++
        const controller = new AbortController()
        const { signal } = controller
        const ice = createTrickleIce(signal,
            (candidate: RTCIceCandidateInit) => !signal.aborted && transmit('candidate', { candidate }),
            () => { if (!signal.aborted) defer(true) })
        const attempt: Attempt = { phase: 'waiting', controller, ice }
        current = attempt
        attemptTimer = window.setTimeout(() => { if (current === attempt) defer(true) }, attemptLimit)
        if (role === 'guest' && !transmit('request')) return
        if (!route.admission || expiresAt !== undefined) void prepare(attempt, expiresAt !== undefined)
    }

    async function prepare(attempt: Attempt, relay: boolean) {
        attempt.phase = 'loading'
        try {
            if (relay) {
                const previousId = attempts === 1 ? renewalId : undefined
                const result = await requestRelay(attempt.controller.signal, route, access, false, previousId)
                if (current !== attempt) return
                if (result.status !== 'admission') access(result.status)
                if (attempt.remoteFailure) return defer(attempt.remoteFailure === 'retry', false)
                if (result.status === 'ok') {
                    if (expiresAt !== undefined && result.expiresAt <= expiresAt) return failed()
                    attempt.endpoint = createEndpoint(result.iceServers, 'relay')
                    attempt.expiresAt = result.expiresAt
                    attempt.renewalId = result.renewalId
                } else if (!route.admission || expiresAt !== undefined && result.status !== 'admission'
                    && !(result.status === 'http' && [401, 403].includes(result.httpStatus))) {
                    if (result.status === 'admission') return defer(false)
                    if (result.status === 'timeout' || result.status === 'network') return defer(true)
                    if (result.status === 'http') {
                        const code = result.httpStatus
                        if (code === 429 || code === 503) return defer(false)
                        if (code === 408 || code >= 500) return defer(true)
                    }
                    return failed()
                }
            }
            if (route.admission && expiresAt !== undefined
                && !transmit(attempt.endpoint ? 'relay' : 'direct')) return
            attempt.endpoint ??= createEndpoint(options.stun)
            verifyChannels(attempt)
            attempt.ice.selectPeer(attempt.endpoint.pc, 'peer', round)
            attempt.phase = 'ready'
            if (role === 'host') transmit('ready')
            else if (attempt.remoteReady) await describe(attempt)
        } catch {
            if (current === attempt) defer(true)
        }
    }

    async function apply(attempt: Attempt, description: RTCSessionDescriptionInit) {
        attempt.phase = 'exchanging'
        await attempt.ice.applyDescription(description)
        if (current !== attempt) return
        if (role === 'host') await describe(attempt)
        else attempt.phase = 'checking'
    }

    async function receive({ action, round: id, description, candidate }: RenewalMessage) {
        if (closed || blocked || !route.renewable) return
        if (!current && (role === 'guest' && !attempts && action === 'due' && id === round
            || role === 'host' && action === 'request' && id === round + 1)) {
            if (!attempts && (performance.now() - started < 30000 || Date.now() < acceptRenewalAt)) return
            return start()
        }
        if (id !== round) return
        if (current?.phase === 'loading' && (action === 'retry' || action === 'stop')) {
            if (current.remoteFailure !== 'stop') current.remoteFailure = action
            return
        }
        if (attempts && action === 'stop') return defer(false, false)
        const attempt = current
        if (!attempt) return
        try {
            if (attempt.phase === 'waiting' && (action === 'direct' || action === 'relay')) {
                await prepare(attempt, action === 'direct')
            } else if (action === 'retry') defer(true, false)
            else if (action === 'candidate') {
                const value = readIceCandidate(candidate)
                if (value) attempt.ice.receive('peer', { candidate: value, attempt: round })
            } else if (action === 'ready' && role === 'guest') {
                attempt.remoteReady = true
                if (attempt.phase === 'ready') await describe(attempt)
            } else if (action === 'description' && description && typeof description.sdp === 'string'
                && (role === 'host' && attempt.phase === 'ready' && description.type === 'offer'
                    || role === 'guest' && attempt.phase === 'offered' && description.type === 'answer')) {
                await apply(attempt, { type: description.type, sdp: description.sdp })
            } else if (action === 'barrier') {
                if (role === 'host' && attempt.phase === 'verified') barrier(attempt)
                else if (role === 'guest' && attempt.phase === 'barrier') {
                    attempt.phase = 'committing'
                    sendControl(attempt, 'commit')
                }
            }
        } catch {
            if (current === attempt) defer(true)
        }
    }

    schedule()
    return { receive, close, waitingForCommit: () => current?.phase === 'committing' }
}
