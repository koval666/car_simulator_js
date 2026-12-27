/// <reference types="vite/client" />
import { createCheckInvitation, refreshSeconds } from './directory.js'
import { externalRelay, nowSeconds, openSignalPeer, pairIceServers } from './nostr.js'
import { stunServers } from './stunServers.js'
import { createTrickleIce } from './trickleIce.js'

type PairSignal = {
    roomId: string
    attempt: string
    proof?: string
}

type InvitationOptions = {
    role: 'host' | 'guest'
    room: string
    onRoom?(message: unknown): void
    onStatus(message: string): void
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
    { role, room, onRoom, onStatus }: InvitationOptions,
    invitationPrefix: string,
    signal: AbortSignal,
    fail: (reason: string) => void) {

    const route = pairRoute()
    if (!room || room.length > 256) throw new Error('Неверный код заезда')
    if (route.iceServers.length) pc.setConfiguration({ iceServers: route.iceServers })

    const invitation = createCheckInvitation(invitationPrefix + room)
    let roomId: string
    let partner: string
    let attempt: string
    let proof: string | undefined
    let negotiating = false
    let refresh: number
    const trickle = createTrickleIce(signal,
        (candidate: RTCIceCandidateInit) => peer.send(partner, { roomId, attempt, proof, candidate }),
        () => fail('Не найден путь для прямого соединения WebRTC'))
    const peer = await openSignalPeer(route.relay, receive, {
        signal, relayTimeoutMs: route.timeoutMs, onCandidate: receiveCandidate,
        onDisconnect: () => fail('Потеряна связь с реле заезда'),
    })
    signal.throwIfAborted()
    signal.addEventListener('abort', () => clearInterval(refresh), { once: true })

    function matches(sender: string, message: PairSignal) {
        if (signal.aborted || message.roomId !== roomId) return false
        if (role === 'host') return message.proof === invitation.guestProof(roomId, sender, message.attempt)
        return sender === roomId && message.attempt === attempt
    }

    function receiveCandidate(sender: string, message: PairSignal & { candidate: RTCIceCandidateInit }) {
        if (matches(sender, message)) trickle.receive(sender, message)
    }

    async function sendDescription() {
        const description = await trickle.prepareDescription(role)
        const confirmation = peer.send(partner, { roomId, attempt, description, proof })
        trickle.sendCandidates()
        await confirmation
    }

    async function receive(sender: string, message: PairSignal & { description: RTCSessionDescriptionInit }) {
        if (negotiating || !matches(sender, message)) return
        if (message.description.type !== (role === 'host' ? 'offer' : 'answer')) return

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
            if (role === 'host') await sendDescription()
        } catch {
            if (!signal.aborted) fail('Ошибка согласования WebRTC')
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
        await sendDescription()
    }
}
