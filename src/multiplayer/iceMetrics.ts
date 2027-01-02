import type { GroupSnapshot } from './groupTypes'
import { RoleMetrics } from './roleMetrics'

type Counters = Record<string, number>
type Candidate = { candidateType?: string, protocol?: string | null, relayProtocol?: string | null }
type SnapshotSample = { snapshot: GroupSnapshot, at: number }
type Link = {
    peer: number
    owner: boolean
    turn: boolean
    start: number
    ready?: number
    last?: number
    pair?: string
    sampledAt?: number
    relays?: number
    transportBytes?: number
    bytesPerSecond?: number
    initial?: string
    route: string
    received: number
    changedAt?: number
    lastSnapshot?: SnapshotSample
    renewalSnapshot?: SnapshotSample
    pending?: boolean
    timer?: number
}

function add(counters: Counters, key: string, value = 1) {
    counters[key] = (counters[key] ?? 0) + value
}

function routeName(local?: Candidate, remote?: Candidate) {
    const near = local?.candidateType === 'relay'
    const far = remote?.candidateType === 'relay'
    if (!near && !far && ![local, remote].every(candidate =>
        ['host', 'srflx', 'prflx'].includes(candidate?.candidateType ?? ''))) return 'unknown'
    const path = near ? far ? 'both' : 'local' : far ? 'remote' : 'direct'
    const protocol = near ? local.relayProtocol : far ? remote.relayProtocol : local?.protocol
    return path + '-' + (protocol && ['udp', 'tcp', 'tls'].includes(protocol) ? protocol : 'unknown')
}

function initialRoute(pc: RTCPeerConnection) {
    try {
        const pair = pc.sctp?.transport.iceTransport.getSelectedCandidatePair()
        if (pair) {
            const candidate = (ice: RTCIceCandidate & Candidate) => ({
                candidateType: ice.type ?? undefined, protocol: ice.protocol, relayProtocol: ice.relayProtocol
            })
            return routeName(candidate(pair.local), candidate(pair.remote))
        }
    } catch {}
    return 'unknown'
}

function routesConflict(sampled: string, selected: string) {
    if (selected === 'unknown' || selected === sampled) return false
    const [path, protocol] = sampled.split('-')
    const [selectedPath, selectedProtocol] = selected.split('-')
    return path === 'direct' || path !== selectedPath
        || (protocol !== 'unknown' && selectedProtocol !== 'unknown')
}

function continuesStream(previous: GroupSnapshot, current: GroupSnapshot) {
    return previous.host === current.host && previous.epoch === current.epoch
        && previous.occupant === current.occupant && previous.generation === current.generation
        && previous.sequence < current.sequence
}

export class IceMetrics {
    readonly roles = new RoleMetrics()
    private links = new Map<RTCPeerConnection, Link>()
    private routes: Record<string, Counters> = {}
    private counts: Counters = {}
    private turnStats: Counters = {}
    private activeRelays = 0
    private relayTime = 0
    private entry?: Counters
    private requested?: number
    private host?: number
    private admitted?: Link

    signal(turnEnabled = false) {
        this.entry = { enabled: Number(turnEnabled), http429: 0 }
        this.requested = performance.now()
    }

    agreed(peer: number) {
        if (this.entry && this.host === peer) this.entry.agreed = 1
        for (const link of this.links.values()) {
            if (link.peer === peer && link.owner) add(this.counts, 'agreed')
        }
    }

    denied() {
        if (this.entry) this.entry.denied = 1
    }

    finishEntry(totals: Counters, success: boolean, cancelled: boolean) {
        const entry = this.entry
        this.entry = undefined
        if (cancelled) return
        if (!entry || this.requested === undefined) {
            add(totals, 'catalog')
            return
        }
        if (!entry.direct && !entry.denied) entry.signal = 1
        if (entry.direct && !entry.signal && !this.admitted && !entry.channel) entry.channel = 1
        if (entry.direct && !entry.signal && (!this.admitted || this.admitted.turn)) entry.directFailed = 1
        if (entry.directFailed && entry.agreed) entry.agreedFailed = 1
        if (success && this.admitted) {
            const route = this.admitted.initial ?? this.admitted.route
            entry[route] = 1
            entry[route + 'Ms'] = Math.round(performance.now() - this.requested)
            if (this.admitted.turn && entry.directFailed) {
                entry.recovered = 1
                if (route !== 'unknown' && !route.startsWith('direct-')) entry.relayRecovered = 1
            }
        }
        for (const [key, value] of Object.entries(entry)) add(totals, key, value)
    }

    access(status: string, httpStatus?: number) {
        if (!['ok', 'disabled', 'cancelled', 'timeout', 'network', 'http', 'invalid', 'expired', 'quota', 'plan'].includes(status)) return
        add(this.counts, 'access_' + status)
        if (this.entry) add(this.entry, 'access_' + status)
        if (status === 'http' && (httpStatus === 429 || httpStatus === 503)) {
            add(this.entry ?? this.turnStats, 'http' + httpStatus)
        }
    }

    renewal(applied: boolean) {
        add(this.counts, applied ? 'renew' : 'renewFail')
    }

    transit(sent: boolean) {
        add(this.counts, 'transit')
        if (!sent) add(this.counts, 'transitMiss')
    }

    private accountRelayTime(now: number) {
        if (this.activeRelays) add(this.counts, 'viaMs', this.activeRelays * (now - this.relayTime))
        this.relayTime = now
    }

    startSnapshotRelay() {
        add(this.counts, 'viaTry')
        let active = false
        return {
            activate: () => {
                this.accountRelayTime(performance.now())
                this.activeRelays++
                active = true
                add(this.counts, 'viaOn')
            },
            stop: (reason: 'fallback' | 'remote' | 'lost' | 'cancelled') => {
                if (active) {
                    this.accountRelayTime(performance.now())
                    this.activeRelays--
                    if (reason === 'fallback' || reason === 'remote') add(this.counts, 'viaBack')
                } else if (reason === 'fallback' || reason === 'lost') add(this.counts, 'viaFail')
            }
        }
    }

    start(pc: RTCPeerConnection, slot: number, peer: number, turn: boolean) {
        const link = { peer, owner: slot < peer, turn, start: performance.now(), route: 'unknown', received: 0 }
        this.links.set(pc, link)
        const phase = turn ? 'turn' : 'direct'
        if (link.owner) add(this.counts, phase)
        if (this.entry) {
            this.host ??= peer
            if (this.host === peer) add(this.entry, phase)
        }
    }

    private row(link: Link) {
        return this.routes[link.route] ??= {}
    }

    private accountTime(link: Link, now: number) {
        if (link.last === undefined || !link.owner) return
        add(this.row(link), 'ms', now - link.last)
        link.last = now
    }

    private recordOpening(link: Link) {
        if (link.ready === undefined || link.initial) return
        link.initial = link.route
        if (!link.owner) return
        const row = this.row(link)
        add(row, link.turn ? 'turnOpened' : 'directOpened')
        add(row, 'connect', link.ready - link.start)
    }

    ready(pc: RTCPeerConnection) {
        const link = this.links.get(pc)
        if (!link || link.ready !== undefined) return
        link.ready = link.last = performance.now()
        link.route = initialRoute(pc)
        if (this.entry && this.host === link.peer) this.admitted = link
        this.observe(pc, link)
    }

    replace(previous: RTCPeerConnection, next: RTCPeerConnection) {
        const link = this.links.get(previous)
        if (!link) return
        this.links.delete(previous)
        clearInterval(link.timer)
        const now = performance.now()
        this.accountTime(link, now)
        this.recordOpening(link)
        link.renewalSnapshot = link.lastSnapshot && now - link.lastSnapshot.at <= 1000 ? link.lastSnapshot : undefined
        if (link.renewalSnapshot) add(this.turnStats, 'renewObserved')
        link.lastSnapshot = undefined
        link.changedAt = undefined
        link.route = initialRoute(next)
        link.received = 0
        link.pair = link.sampledAt = undefined
        link.pending = false
        this.links.set(next, link)
        this.observe(next, link)
    }

    private observe(pc: RTCPeerConnection, link: Link) {
        void this.sample(pc, link)
        link.timer = window.setInterval(() => void this.sample(pc, link), 2000)
    }

    private freshLink(peer: number) {
        for (const [pc, link] of this.links) {
            if (link.peer !== peer || link.sampledAt === undefined || performance.now() - link.sampledAt >= 3000
                || pc.connectionState !== 'connected' || link.route === 'unknown') continue
            if (routesConflict(link.route, initialRoute(pc))) return
            return link
        }
    }

    path(peer: number) {
        const link = this.freshLink(peer)
        if (link) return link.route.startsWith('direct-') ? 'direct' : 'turn'
    }

    relayCount(peer: number) {
        return this.freshLink(peer)?.relays
    }

    turnBytesPerSecond(peer: number) {
        const link = this.freshLink(peer)
        if (link?.relays === undefined) return
        return link.relays ? link.bytesPerSecond : 0
    }

    private async sample(pc: RTCPeerConnection, link: Link) {
        if (this.links.get(pc) !== link || link.pending) return
        link.pending = true
        const started = performance.now()
        try {
            const stats = await pc.getStats()
            if (this.links.get(pc) !== link) return
            const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId)
            const pair = stats.get(transport?.selectedCandidatePairId)
            if (!pair) {
                link.lastSnapshot = undefined
                link.sampledAt = undefined
                return
            }
            const local = stats.get(pair.localCandidateId)
            const remote = stats.get(pair.remoteCandidateId)
            const route = routeName(local, remote)
            const bytes = transport.bytesReceived
            const total = bytes + transport.bytesSent
            const elapsed = started - (link.sampledAt ?? started)
            if (elapsed >= 3000) link.lastSnapshot = undefined
            link.bytesPerSecond = link.pair === pair.id && link.route === route && elapsed > 0 && elapsed < 3000
                && link.transportBytes !== undefined && Number.isSafeInteger(total) && total >= link.transportBytes
                ? (total - link.transportBytes) * 1000 / elapsed : undefined
            link.transportBytes = Number.isSafeInteger(total) ? total : undefined
            link.relays = [local, remote].every(candidate =>
                ['host', 'srflx', 'prflx', 'relay'].includes(candidate?.candidateType))
                ? Number(local.candidateType === 'relay') + Number(remote.candidateType === 'relay') : undefined
            if (link.pair && (link.pair !== pair.id || link.route !== route)) {
                const now = performance.now()
                this.accountTime(link, now)
                link.lastSnapshot = undefined
                if (link.owner && link.pair !== pair.id) {
                    link.changedAt = now
                    add(this.counts, 'changes')
                }
            }
            link.route = route
            link.pair = pair.id
            link.sampledAt = started
            this.recordOpening(link)
            if (Number.isSafeInteger(bytes) && bytes >= link.received) {
                add(this.row(link), 'rx', bytes - link.received)
                link.received = bytes
            }
            if (this.links.size === 1) return
            let direct = false
            let turn = false
            for (const other of this.links.values()) {
                if (other.route.startsWith('direct-')) direct = true
                else if (other.route !== 'unknown') turn = true
            }
            if (direct && turn) this.counts.mixed = 1
        } catch {
            // Получение RTCStatsReport может завершиться после закрытия транспорта.
            if (this.links.get(pc) === link) {
                link.lastSnapshot = undefined
                link.sampledAt = undefined
            }
        } finally {
            if (this.links.get(pc) === link) link.pending = false
        }
    }

    clock(pc: RTCPeerConnection, rttMs: number) {
        const link = this.links.get(pc)
        if (!link?.owner || link.ready === undefined) return
        const row = this.row(link)
        add(row, 'ping', rttMs)
        add(row, 'samples')
    }

    resetSnapshotStream(peer: number) {
        for (const link of this.links.values()) {
            if (link.peer !== peer) continue
            link.lastSnapshot = undefined
            link.renewalSnapshot = undefined
        }
    }

    snapshot(peer: number, snapshot: GroupSnapshot, via?: number) {
        if (snapshot.slot !== peer) return
        if (via !== undefined || snapshot.hz !== 60) return this.resetSnapshotStream(peer)
        for (const link of this.links.values()) {
            if (link.peer !== peer || link.ready === undefined) continue
            const renewal = link.renewalSnapshot
            link.renewalSnapshot = undefined

            const now = performance.now()
            if (renewal && continuesStream(renewal.snapshot, snapshot)) {
                add(this.turnStats, 'renewResumed')
                this.turnStats.renewGapMs = Math.max(this.turnStats.renewGapMs ?? 0, now - renewal.at)
            }

            if (link.sampledAt === undefined || now - link.sampledAt >= 3000 || !link.relays) {
                link.lastSnapshot = undefined
                return
            }
            const previous = link.lastSnapshot?.snapshot
            link.lastSnapshot = { snapshot, at: now }
            if (!previous || !continuesStream(previous, snapshot)) return
            const direction = snapshot.slot === snapshot.host ? 'fromHost' : 'toHost'
            add(this.turnStats, direction + 'Received')
            add(this.turnStats, direction + 'Skipped', snapshot.sequence - previous.sequence - 1)
            return
        }
    }

    probe(peer: number, lost?: boolean) {
        if (lost === undefined) return
        for (const link of this.links.values()) {
            if (link.peer !== peer || link.ready === undefined) continue
            const row = this.row(link)
            add(row, 'sent')
            if (lost) add(row, 'lost')
            return
        }
    }

    end(pc: RTCPeerConnection, reason: 'signal' | 'channel' | 'drop' | 'closed' | 'cancelled') {
        const link = this.links.get(pc)
        if (!link) return
        this.links.delete(pc)
        clearInterval(link.timer)
        const now = performance.now()
        this.accountTime(link, now)
        if (link.ready !== undefined) {
            this.recordOpening(link)
            if (link.owner && reason === 'drop') {
                add(this.row(link), 'drops')
                if (link.changedAt !== undefined && now - link.changedAt <= 10000) add(this.turnStats, 'changeDrops')
            }
        } else if (reason === 'signal' || reason === 'channel') {
            if (link.owner) add(this.counts, reason)
            if (this.entry && this.host === link.peer) {
                add(this.entry, reason)
                if (!link.turn && reason === 'channel') this.entry.directFailed = 1
            }
        }
    }

    summary(includeRoles = false) {
        const now = performance.now()
        for (const link of this.links.values()) this.accountTime(link, now)
        this.accountRelayTime(now)
        const roles = includeRoles ? this.roles.summary() : undefined
        if (!roles && !Object.keys(this.counts).length && !Object.keys(this.routes).length) return
        const turnStats = includeRoles ? this.turnStats : undefined
        return JSON.stringify({ counts: this.counts, routes: this.routes, roles, turnStats },
            (_, value) => typeof value === 'number' ? Math.round(value) : value)
    }
}
