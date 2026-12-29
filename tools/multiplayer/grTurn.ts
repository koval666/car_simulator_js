import { loadTurnAccess } from './turnAccess.js'

const directWaitMs = 5000

type TurnOptions = {
    role: 'host' | 'guest'
    signal: AbortSignal
    opened(): boolean
    send(message: 'turnNeeded' | 'turnRequest' | 'turnReady' | 'turnUnavailable'): Promise<unknown>
    access(status: string): void
    offer(servers: RTCIceServer[]): void
    failed(reason: string): void
}

export function createTurnFallback({ role, signal, opened, send, access, offer, failed }: TurnOptions) {
    let stage: 'pending' | 'available' | 'loading' | 'ready' | 'disabled' | 'switched' = 'pending'
    let timer: number
    let directError: string | undefined
    let servers: RTCIceServer[] | undefined
    let remoteReady = false
    signal.addEventListener('abort', () => {
        clearTimeout(timer)
        servers = undefined
    }, { once: true })

    function stopped() {
        return signal.aborted || role === 'guest' && opened() || stage === 'disabled' || stage === 'switched'
    }

    function disable() {
        if (stopped()) return
        clearTimeout(timer)
        servers = undefined
        stage = 'disabled'
        if (directError) failed(directError)
    }

    function tryOffer() {
        if (role !== 'guest' || !remoteReady || !servers || stopped()) return
        stage = 'switched'
        offer(servers)
    }

    async function prepare() {
        if (stage !== 'available' || stopped()) return
        clearTimeout(timer)
        stage = 'loading'
        if (role === 'guest') void send('turnRequest').catch(() => {})

        const result = await loadTurnAccess(signal)
        access(result.status)
        if (stopped()) return
        if (result.status !== 'ok') {
            void send('turnUnavailable').catch(() => {})
            disable()
            return
        }

        servers = result.iceServers
        stage = 'ready'
        if (role === 'host') void send('turnReady').catch(() => {})
        else tryOffer()
    }

    function agreed(available: boolean) {
        if (!available) return disable()
        if (stopped()) return
        stage = 'available'
        if (role !== 'guest') return
        if (directError) void prepare()
        else timer = window.setTimeout(prepare, directWaitMs)
    }

    function directFailed(reason: string) {
        if (stopped()) return failed(reason)
        if (directError) return
        directError = reason
        if (role === 'guest') void prepare()
        else if (stage === 'available') void send('turnNeeded').catch(() => {})
    }

    function receive(message: unknown) {
        if (stopped()) return
        if (role === 'guest' && message === 'turnNeeded') directFailed('Нет прямого соединения WebRTC')
        if (message === 'turnUnavailable') disable()
        if (role === 'host' && message === 'turnRequest') void prepare()
        if (role === 'guest' && message === 'turnReady' && (stage === 'loading' || stage === 'ready')) {
            remoteReady = true
            tryOffer()
        }
    }

    function acceptOffer() {
        if (stage !== 'ready' || stopped() || role !== 'host') return
        stage = 'switched'
        return servers
    }

    return { agreed, directFailed, receive, acceptOffer }
}
