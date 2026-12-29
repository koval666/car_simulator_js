/// <reference types="vite/client" />
import { createCheckInvitation, refreshSeconds } from './directory.js'
import { externalRelay, nowSeconds, openSignalPeer, pairIceServers } from './nostr.js'
import { stunServers } from './stunServers.js'
import { createTrickleIce } from './trickleIce.js'
import { createTurnFallback } from './grTurn'

type PairSignal = {
    roomId: string
    attempt: string
    proof?: string
    turn?: 'available' | 'relay'
}

type InvitationOptions = {
    role: 'host' | 'guest'
    room: string
    onRoom?(message: unknown): void
    onStatus(message: string): void
    turnEnabled?: boolean
    onTurnAvailable?(): void
    ice?: { access(status: string): void }
}

type Connection = {
    fail(reason: string, code?: 'initialConnectionFailed'): void
    connectionFailed(reason: string): void
    switchToTurn(iceServers: RTCIceServer[]): RTCPeerConnection
    exchanging(): void
    opened(): boolean
    onDirectFailure(handler: (reason: string) => void): void
}

export const publicRelays = {
    primal: 'wss://relay.primal.net/',
    nostr: 'wss://relay.nostr.net/',
}

function externalRoute(urls: string[]) {
    const relay = urls.map(externalRelay)
    const stun = stunServers.find(server => server.name === 'Cloudflare')!
    return { relay, iceServers: pairIceServers(relay, stun.url), refreshMs: refreshSeconds * 1000, timeoutMs: 15000 }
}

export function pairRoute() {
    if (import.meta.env.PROD) return externalRoute(Object.values(publicRelays))

    const base = import.meta.env.VITE_MULTIPLAYER_RELAY
    if (base && location.hostname === '127.0.0.1') {
        return { relay: [base + '/a', base + '/b'], iceServers: [], refreshMs: 2000, timeoutMs: 3000 }
    }

    const url = import.meta.env.VITE_PHONE_RELAY
    if (location.protocol !== 'https:' || url !== `wss://${location.host}/__multiplayer/relay`) {
        throw new Error('Откройте заезд через HTTPS на стенде с реле или запустите локальный стенд мультиплеера')
    }
    return externalRoute([url])
}

export async function connectGrPair(pc: RTCPeerConnection,
    { role, room, onRoom, onStatus, turnEnabled, onTurnAvailable, ice }: InvitationOptions,
    invitationPrefix: string,
    signal: AbortSignal,
    connection: Connection) {

    const { fail } = connection
    const route = pairRoute()
    if (!room || room.length > 256) throw new Error('Неверный код заезда')
    if (route.iceServers.length) pc.setConfiguration({ iceServers: route.iceServers })

    const invitation = createCheckInvitation(invitationPrefix + room)
    let roomId: string
    let partner: string
    let attempt: string
    let proof: string | undefined
    let negotiating = false
    let usingTurn = false
    let relayDescription = false
    let refresh: number
    const trickle = createTrickleIce(signal,
        (candidate: RTCIceCandidateInit) => peer.send(partner, { roomId, attempt, proof, candidate }),
        () => {
            const reason = 'Не найден путь для прямого соединения WebRTC'
            if (turnEnabled) connection.connectionFailed(reason)
            else fail(reason)
        })
    const relay = turnEnabled && createTrickleIce(signal,
        (candidate: RTCIceCandidateInit) => peer.send(partner, { roomId, attempt, proof, candidate, turn: 'relay' }),
        () => connection.connectionFailed('Не найден путь через TURN'))
    const fallback = turnEnabled && createTurnFallback({
        role, signal, opened: connection.opened,
        send: room => peer.send(partner, { roomId, attempt, proof, room }),
        access: status => ice?.access(status),
        offer: servers => void offerRelay(servers),
        failed: reason => fail(reason, 'initialConnectionFailed'),
    })
    if (fallback) connection.onDirectFailure(fallback.directFailed)
    const peer = await openSignalPeer(route.relay, receive, {
        signal, relayTimeoutMs: route.timeoutMs, onCandidate: receiveCandidate,
        onRoom: receiveControl,
        onDisconnect: () => fail('Потеряна связь с реле заезда'),
    })
    signal.throwIfAborted()
    signal.addEventListener('abort', () => clearInterval(refresh), { once: true })

    function matches(sender: string, message: PairSignal) {
        if (signal.aborted || message.roomId !== roomId) return false
        if (partner && (sender !== partner || message.attempt !== attempt)) return false
        if (role === 'host') return message.proof === invitation.guestProof(roomId, sender, message.attempt)
        return sender === roomId && message.attempt === attempt
    }

    function receiveCandidate(sender: string, message: PairSignal & { candidate: RTCIceCandidateInit }) {
        if (!matches(sender, message)) return
        if (message.turn === 'relay') {
            if (relay && partner) relay.receive(sender, message)
        } else if (!usingTurn) trickle.receive(sender, message)
    }

    function receiveControl(sender: string, message: PairSignal, control: unknown) {
        if (fallback && partner && matches(sender, message)) fallback.receive(control)
    }

    async function sendDescription(ice: ReturnType<typeof createTrickleIce>, turn?: PairSignal['turn']) {
        const description = await ice.prepareDescription(role)
        const confirmation = peer.send(partner, { roomId, attempt, description, proof, turn })
        ice.sendCandidates()
        await confirmation
    }

    function startRelay(servers: RTCIceServer[]) {
        trickle.stop()
        usingTurn = true
        onStatus('Устанавливаем соединение через TURN')
        relay.selectPeer(connection.switchToTurn(servers), partner, attempt)
    }

    async function offerRelay(servers: RTCIceServer[]) {
        try {
            startRelay(servers)
            await sendDescription(relay, 'relay')
        } catch {
            if (!signal.aborted) fail('Ошибка согласования TURN')
        }
    }

    async function receiveRelay(description: RTCSessionDescriptionInit) {
        if (!fallback || relayDescription) return
        try {
            if (role === 'host') {
                const servers = fallback.acceptOffer()
                if (!servers) return
                startRelay(servers)
            } else if (!usingTurn) return
            relayDescription = true
            await relay.applyDescription(description)
            connection.exchanging()
            if (role === 'host') await sendDescription(relay, 'relay')
        } catch {
            if (!signal.aborted) fail('Ошибка согласования TURN')
        }
    }

    async function receive(sender: string, message: PairSignal & { description: RTCSessionDescriptionInit }) {
        if (!matches(sender, message)) return
        if (message.description.type !== (role === 'host' ? 'offer' : 'answer')) return
        if (message.turn === 'relay') return receiveRelay(message.description)
        if (negotiating) return

        negotiating = true
        if (role === 'host') {
            clearInterval(refresh)
            partner = sender
            attempt = message.attempt
            trickle.selectPeer(pc, partner, attempt)
        }
        onStatus('Устанавливаем соединение WebRTC')
        try {
            await trickle.applyDescription(message.description)
            connection.exchanging()
            const available = !!fallback && message.turn === 'available'
            if (available) onTurnAvailable?.()
            if (fallback) fallback.agreed(available)
            if (role === 'host' && !signal.aborted) await sendDescription(trickle, available ? 'available' : undefined)
        } catch {
            if (!signal.aborted && !usingTurn) fail('Ошибка согласования WebRTC')
        }
    }

    if (role === 'host') {
        roomId = peer.identity.publicKey
        onStatus('Ждём второго водителя')
        const publish = () => peer.publish(invitation.sign(peer.identity, nowSeconds()))
        await publish()
        if (signal.aborted || negotiating) return

        // Поиск принимает только свежие объявления после открытия подписки.
        refresh = window.setInterval(() => {
            publish().catch(() => {
                if (!signal.aborted && !negotiating) fail('Не удалось обновить приглашение')
            })
        }, onRoom ? 1000 : route.refreshMs)
    } else {
        onStatus('Ищем заезд')
        roomId = await peer.waitForHost(invitation)
        signal.throwIfAborted()
        partner = roomId
        attempt = crypto.randomUUID()
        proof = invitation.guestProof(roomId, peer.identity.publicKey, attempt)
        trickle.selectPeer(pc, partner, attempt)
        try {
            await sendDescription(trickle, turnEnabled ? 'available' : undefined)
        } catch (error) {
            if (!negotiating) throw error
        }
    }
}
