import type { DriverProfile } from '../profile'
import { canStartPair } from './availability'
import {
    trioSlots, type GroupCallbacks, type GroupChannel, type GroupInput, type GroupMessage,
    type GroupOptions, type GroupSlot, type GroupStats,
} from './groupTypes'

type Transport = { startGroupChannel(options: GroupCallbacks): GroupChannel }

export function groupStats(host: GroupSlot, peers: number, channels: Iterable<GroupChannel>) {
    const result: GroupStats = {
        host, peers, connected: peers > 0, rttMs: null,
        txHz: 0, rxHz: 0, dropped: 0, queueBytes: 0, bytes: 0,
    }
    for (const channel of channels) {
        const stats = channel.stats()
        if (stats.rttMs !== null) result.rttMs = Math.max(result.rttMs ?? 0, stats.rttMs)
        result.txHz += stats.txHz
        result.rxHz += stats.rxHz
        result.dropped += stats.dropped
        result.queueBytes += stats.queueBytes
        result.bytes = stats.bytes
    }
    return result
}

export class GroupSession {
    private readonly channels = new Map<GroupSlot, GroupChannel>()
    private readonly offsets = new Map<GroupSlot, number>()
    private host: GroupSlot = 0
    private voted = false
    private peerVoted = false
    private closed = false

    constructor(readonly options: GroupOptions,
        private readonly receive: (message: GroupInput) => void) {}

    async start(status: (message: string) => void) {
        if (!import.meta.env.DEV || !canStartPair()) {
            status('Групповой заезд недоступен на этом стенде')
            return
        }

        try {
            const modules = import.meta.glob<Transport>('/tools/multiplayer/grGroupPacket.ts')
            const { startGroupChannel } = await modules['/tools/multiplayer/grGroupPacket.ts']()
            if (this.closed) return

            for (const peer of trioSlots) {
                if (peer === this.options.slot) continue
                const channel = startGroupChannel({
                    ...this.options, peer,
                    onStatus: () => {
                        if (!this.offsets.size) status('Ждём подключения водителей')
                    },
                    onReady: offset => {
                        this.link(peer, offset)
                        status(this.offsets.size === 2 ? 'Все водители подключены' : 'Один водитель подключён')
                    },
                    onClock: offset => this.link(peer, offset),
                    onSnapshot: snapshot => this.receive({ type: 'groupSnapshot', snapshot }),
                    onEvent: event => {
                        if (event.type === 'transfer') {
                            this.peerVoted = true
                            this.tryTransfer()
                        } else {
                            this.receive({ type: 'groupEvent', event, epoch: 0 })
                        }
                    },
                    onClose: reason => {
                        this.disconnect(peer)
                        if (!this.offsets.size) status(reason)
                    },
                })
                this.channels.set(peer, channel)
            }
        } catch {
            if (this.closed) return
            this.close()
            status('Не удалось запустить связь для заезда')
        }
    }

    private link(peer: GroupSlot, offsetMs: number) {
        this.offsets.set(peer, offsetMs)
        this.receive({ type: 'groupLink', peer, connected: true, offsetMs, host: this.host })
    }

    private disconnect(peer: GroupSlot) {
        this.channels.delete(peer)
        if (!this.offsets.delete(peer)) return
        this.receive({ type: 'groupLink', peer, connected: false, offsetMs: 0, host: this.host })
        if (peer !== 0 || !this.offsets.size) return

        const { slot } = this.options
        const other = slot === 1 ? 2 : 1
        this.voted = true
        this.channels.get(other)?.sendEvent({ type: 'transfer', slot })
        this.tryTransfer()
    }

    private tryTransfer() {
        if (this.host !== 0 || !this.voted || !this.peerVoted || !this.offsets.size) return
        this.host = 1
        this.attach()
    }

    attach() {
        for (const [peer, offsetMs] of this.offsets) this.link(peer, offsetMs)
    }

    send(message: GroupMessage) {
        for (const [peer, channel] of this.channels) {
            if (message.type === 'groupEvent' && message.event.type === 'impact' && message.event.recipient !== peer) continue
            if (message.type === 'groupEvent') channel.sendEvent(message.event)
            else channel.sendSnapshot(message.snapshot)
        }
    }

    setDriverProfile(profile: DriverProfile) {
        for (const channel of this.channels.values()) channel.setDriverProfile(profile)
    }

    opponentProfile(slot: GroupSlot) {
        return this.channels.get(slot)?.opponentProfile
    }

    stats() {
        return groupStats(this.host, this.offsets.size, this.channels.values())
    }

    close() {
        if (this.closed) return
        this.closed = true
        for (const channel of this.channels.values()) channel.close()
        for (const peer of this.offsets.keys()) {
            this.receive({ type: 'groupLink', peer, connected: false, offsetMs: 0, host: this.host })
        }
        this.channels.clear()
        this.offsets.clear()
    }
}
