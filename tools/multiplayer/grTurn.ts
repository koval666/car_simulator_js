import { backgroundCheckMs, interactiveCheckMs, requestRelay } from './turnAdmission'

const directWaitMs = 5000
const singleRelayMs = 5000
const finalRelayMs = 12500
const admissionMs = 2000
const noticeTimeoutMs = 1000

type Role = 'host' | 'guest'
type Mode = Role | 'both'
export type TurnStage = { turnStage?: number, turnMode?: Mode }
export type TurnRoute = {
    stun: RTCIceServer[]
    admission: boolean
    iceServers?: RTCIceServer[]
    expiresAt?: number
    renewalId?: string
    renewable: boolean
    tlsOnly: boolean
}
export type TurnAttempt = {
    stage: TurnStage
    signal: AbortSignal
    route?: TurnRoute
    switched: boolean
}

type TurnOptions = {
    role: Role
    signal: AbortSignal
    deadline?: number
    stun: RTCIceServer[]
    joining: boolean
    extendEntry?(extraMs: number): void
    preferHost: boolean
    cloudflare: boolean
    tlsOnly: boolean
    send(message: string, stage?: TurnStage): Promise<unknown>
    access(status: string): void
    begin(attempt: TurnAttempt): void
    offer(attempt: TurnAttempt): void
    failed(reason: string): void
}

function relayModes(preferHost: boolean, guestTls: boolean, hostTls: boolean): Mode[] {
    if (guestTls && hostTls) return ['both']
    if (guestTls) return ['guest', 'both']
    if (hostTls) return ['host', 'both']
    return preferHost ? ['host', 'guest', 'both'] : ['guest', 'host', 'both']
}

export function sameTurnStage(a: TurnStage, b: TurnStage) {
    return a.turnStage === b.turnStage && a.turnMode === b.turnMode
}

export function createTurnFallback(options: TurnOptions) {
    const { role, signal, cloudflare, tlsOnly, access, begin, offer, failed } = options
    let deadline = Math.min(options.deadline ?? Infinity, performance.now() + 30000) - admissionMs
    let available: boolean | undefined
    let negotiated = false
    let admission = false
    let extended = false
    let modes: Mode[] = []
    let current: TurnAttempt | undefined
    let lastStage: TurnStage | undefined
    let controller: AbortController | undefined
    let timer: number
    let deadlineTimer: number
    let finishing = false
    let directError: string | undefined
    let replaced = false
    let remoteReady = false
    let step = 0

    function stopStage() {
        clearTimeout(timer)
        controller?.abort()
        current = undefined
    }

    signal.addEventListener('abort', () => {
        stopStage()
        clearTimeout(deadlineTimer)
    }, { once: true })

    function send(message: string, stage?: TurnStage) {
        void options.send(message, stage).catch(() => {})
    }

    function finish(reason: string) {
        if (finishing || signal.aborted) return
        if (!lastStage) return failed(reason)
        finishing = true
        const notice = negotiated ? 'turnClosed' : 'turnUnavailable'
        const delay = Math.max(0, Math.min(noticeTimeoutMs, deadline - performance.now()))
        function close() {
            clearTimeout(timer)
            if (!signal.aborted) failed(reason)
        }
        // Пул публикует сигнал асинхронно. Немедленное закрытие отменило бы его до отправки.
        timer = window.setTimeout(close, delay)
        void options.send(notice, lastStage).then(close, close)
    }

    function disable(notify = false, reason = 'Нет соединения через TURN') {
        if (signal.aborted || finishing) return
        stopStage()
        clearTimeout(deadlineTimer)
        available = false
        if (replaced || admission && lastStage) finish(reason)
        else if (directError) finish(directError)
        else if (notify) send('turnUnavailable', lastStage)
    }

    function allowCheckTime() {
        if (!admission || extended || !options.extendEntry) return
        extended = true
        const extra = interactiveCheckMs + backgroundCheckMs
        deadline += extra
        options.extendEntry(extra)
        if (role === 'host') {
            clearTimeout(deadlineTimer)
            deadlineTimer = window.setTimeout(() => disable(), Math.max(0, deadline - performance.now()))
        }
    }

    function checkTime(mode: Mode) {
        if (!admission) return 0
        if (!options.extendEntry) return backgroundCheckMs
        const joining = options.joining ? role : role === 'host' ? 'guest' : 'host'
        return mode === 'both' || mode === joining ? interactiveCheckMs : backgroundCheckMs
    }

    function next() {
        if (!available || signal.aborted || role !== 'guest') return
        stopStage()
        allowCheckTime()
        const remaining = deadline - performance.now()
        if (negotiated && remaining <= 0) return disable()
        if (negotiated && remaining < singleRelayMs + finalRelayMs && modes.includes('both')) modes = ['both']
        const mode = modes.shift()
        if (!mode) return disable()

        const stage = negotiated ? { turnStage: ++step, turnMode: mode } : {}
        if (negotiated) {
            const duration = mode === 'both' ? finalRelayMs : singleRelayMs
            timer = window.setTimeout(next, Math.min(remaining, duration + checkTime(mode)))
        }
        send('turnRequest', stage)
        void prepare(stage)
    }

    function tryOffer(attempt: TurnAttempt) {
        if (attempt.switched || !remoteReady || !attempt.route || attempt.signal.aborted) return
        if (negotiated && performance.now() >= deadline) return disable()
        if (admission) {
            clearTimeout(timer)
            const duration = attempt.stage.turnMode === 'both' ? finalRelayMs : singleRelayMs
            timer = window.setTimeout(next, Math.min(deadline - performance.now(), duration))
        }
        attempt.switched = replaced = true
        offer(attempt)
    }

    async function prepare(stage: TurnStage) {
        controller = new AbortController()
        const attempt: TurnAttempt = { stage, signal: controller.signal, switched: false }
        lastStage = stage
        current = attempt
        remoteReady = false
        begin(attempt)
        const route: TurnRoute = { renewable: negotiated, tlsOnly, admission, stun: options.stun }
        if (!negotiated || stage.turnMode === 'both' || stage.turnMode === role) {
            const result = await requestRelay(attempt.signal, route, access, options.joining)
            if (attempt.signal.aborted) return
            if (result.status !== 'admission') access(result.status)
            if (result.status !== 'ok') {
                if (negotiated && (admission || result.status === 'timeout' || result.status === 'network')) {
                    if (role === 'guest') {
                        modes = modes.filter(mode => mode === 'host')
                        next()
                    } else {
                        stopStage()
                        send('turnOffline', stage)
                    }
                } else disable(true)
                return
            }
            route.iceServers = result.iceServers
            if (cloudflare) {
                route.expiresAt = result.expiresAt
                route.renewalId = result.renewalId
            }
        }

        attempt.route = route
        if (role === 'host') send('turnReady', stage)
        else tryOffer(attempt)
    }

    function agreed(enabled: boolean, versioned: boolean, remoteTls: boolean, supportsAdmission: boolean) {
        if (signal.aborted || available !== undefined) return
        if (!enabled) return disable()
        available = true
        negotiated = cloudflare && versioned
        admission = negotiated && supportsAdmission
        const guestTls = role === 'guest' ? tlsOnly : remoteTls
        const hostTls = role === 'guest' ? remoteTls : tlsOnly
        modes = negotiated ? relayModes(options.preferHost, guestTls, hostTls) : ['both']
        if (role === 'host') {
            if (negotiated) deadlineTimer = window.setTimeout(() => disable(), Math.max(0, deadline - performance.now()))
            if (directError) send('turnNeeded')
        } else if (directError) next()
        else timer = window.setTimeout(next, directWaitMs)
    }

    function directFailed(reason: string) {
        if (signal.aborted) return
        if (available === false) return finish(reason)
        if (directError) return
        directError = reason
        if (!available || current || replaced) return
        if (role === 'guest') next()
        else send('turnNeeded')
    }

    function relayFailed(attempt: TurnAttempt, reason: string) {
        if (attempt !== current || attempt.signal.aborted) return
        if (!negotiated) return disable(false, reason)
        if (role === 'guest') next()
        else {
            stopStage()
            send('turnFailed', attempt.stage)
        }
    }

    function receive(message: unknown, stage: TurnStage) {
        if (signal.aborted || finishing) return
        if (negotiated && message === 'turnClosed' && lastStage && sameTurnStage(stage, lastStage)) {
            return failed('Партнёр завершил попытку соединения WebRTC')
        }
        if (!available) return
        if (message === 'turnNeeded' && role === 'guest' && !current) return directFailed('Нет прямого соединения WebRTC')
        if (negotiated !== (stage.turnStage !== undefined)) return
        if (role === 'host' && message === 'turnRequest') {
            if (negotiated) {
                if (stage.turnStage! <= step || !stage.turnMode || !modes.includes(stage.turnMode)
                    || performance.now() >= deadline) return
                allowCheckTime()
                step = stage.turnStage!
                modes = stage.turnMode === 'both' ? [] : modes.filter(mode => mode !== stage.turnMode)
            } else if (current) return
            stopStage()
            void prepare({ turnStage: stage.turnStage, turnMode: stage.turnMode })
            return
        }
        if (!current || !sameTurnStage(stage, current.stage)) return
        if (message === 'turnUnavailable') return disable()
        if (role !== 'guest') return
        if (message === 'turnReady') {
            remoteReady = true
            tryOffer(current)
        } else if (negotiated && (message === 'turnFailed' || message === 'turnOffline')) {
            if (message === 'turnOffline') modes = modes.filter(mode => mode === 'guest')
            next()
        }
    }

    function acceptOffer(attempt: TurnAttempt) {
        if (role !== 'host' || current !== attempt || !attempt.route || attempt.switched
            || negotiated && performance.now() >= deadline) return false
        attempt.switched = replaced = true
        return true
    }

    return { agreed, directFailed, relayFailed, receive, acceptOffer }
}
