import type { DriverProfile } from '../profile'
import type { GroupSlot } from './groupTypes'
import type { PairMessage, Request } from '../simulation/simulationProtocol'
import { canStartPair } from './availability'
import type { PairCallbacks, PairChannel, PairOptions } from './types'

type Transport = { startTrackChannel(callbacks: PairCallbacks): PairChannel }
type Incoming = PairMessage | Extract<Request, { type: 'pairLink' }>

export class PairSession {
    private channel?: PairChannel
    private offsetMs?: number
    private closed = false

    constructor(readonly options: PairOptions,
        private readonly receive: (message: Incoming) => void) {}

    async start(status: (message: string) => void) {
        if (!import.meta.env.DEV || !canStartPair()) {
            status('Заезд вдвоём недоступен на этом стенде')
            return
        }

        try {
            const modules = import.meta.glob<Transport>('/tools/multiplayer/grChannel.ts')
            const { startTrackChannel } = await modules['/tools/multiplayer/grChannel.ts']()
            if (this.closed) return

            this.channel = startTrackChannel({
                ...this.options,
                onStatus: status,
                onReady: offset => this.link(offset),
                onClock: offset => this.link(offset),
                onSnapshot: snapshot => this.receive({ type: 'pairSnapshot', snapshot }),
                onEvent: event => this.receive({ type: 'pairEvent', event }),
                onClose: reason => {
                    this.close()
                    status(reason)
                }
            })
        } catch {
            if (!this.closed) status('Не удалось запустить связь для заезда')
        }
    }

    private link(offsetMs: number) {
        this.offsetMs = offsetMs
        this.attach()
    }

    attach() {
        if (this.offsetMs === undefined) return
        this.receive({ type: 'pairLink', connected: true, offsetMs: this.offsetMs })
    }

    send(message: PairMessage) {
        if (message.type === 'pairEvent') this.channel?.sendEvent(message.event)
        else this.channel?.sendSnapshot(message.snapshot)
    }

    setDriverProfile(profile: DriverProfile) {
        this.channel?.setDriverProfile(profile)
    }

    opponentProfile(slot: GroupSlot) {
        const peer = this.options.role === 'host' ? 1 : 0
        return slot === peer ? this.channel?.opponentProfile : undefined
    }

    stats() {
        return this.channel?.stats()
    }

    close() {
        if (this.closed) return
        this.closed = true
        this.channel?.close()
        if (this.offsetMs !== undefined) this.receive({ type: 'pairLink', connected: false, offsetMs: 0 })
        this.offsetMs = undefined
    }
}
