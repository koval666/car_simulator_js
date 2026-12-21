/// <reference types="vite/client" />
import { createCheckInvitation } from './directory.js'
import { nowSeconds, openSignalPeer } from './nostr.js'
import { describe } from './rtcLink.js'

type Offer = {
    roomId: string
    attempt: string
    proof?: string
    description: RTCSessionDescriptionInit
}

type InvitationOptions = {
    role: 'host' | 'guest'
    room: string
    onStatus(message: string): void
}

export async function connectLocalPair(pc: RTCPeerConnection,
    { role, room, onStatus }: InvitationOptions,
    signal: AbortSignal,
    fail: (reason: string) => void) {

    const base = import.meta.env.VITE_MULTIPLAYER_RELAY
    if (!base || location.hostname !== '127.0.0.1') throw new Error('Запустите локальный стенд мультиплеера')
    if (!room || room.length > 128) throw new Error('Неверный код заезда')

    const invitation = createCheckInvitation('gr86-pair-v1:' + room)
    let roomId: string
    let attempt: string
    let negotiating = false
    let refresh: number
    const peer = await openSignalPeer([base + '/a', base + '/b'], receive, {
        signal,
        onDisconnect: () => fail('Потеряна связь с локальными реле'),
    })
    signal.throwIfAborted()
    signal.addEventListener('abort', () => clearInterval(refresh), { once: true })

    async function sendDescription(recipient: string, proof?: string) {
        const description = await describe(pc, signal)
        signal.throwIfAborted()
        await peer.send(recipient, { roomId, attempt, description, proof })
    }

    async function receive(sender: string, message: Offer) {
        if (signal.aborted || negotiating || message.roomId !== roomId) return
        if (role === 'host') {
            if (message.description.type !== 'offer'
                || message.proof !== invitation.guestProof(roomId, sender, message.attempt)) return
            clearInterval(refresh)
            attempt = message.attempt
        } else if (sender !== roomId || message.attempt !== attempt || message.description.type !== 'answer') {
            return
        }

        negotiating = true
        onStatus('Устанавливаем соединение WebRTC')
        try {
            await pc.setRemoteDescription(message.description)
            if (role === 'host') await sendDescription(sender)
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
        }, 2000)
    } else {
        onStatus('Ищем заезд на локальном стенде')
        roomId = await peer.waitForHost(invitation)
        signal.throwIfAborted()
        attempt = crypto.randomUUID()
        await sendDescription(roomId, invitation.guestProof(roomId, peer.identity.publicKey, attempt))
    }
}
