import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'

const tagBytes = sha256.outputLen
export const tunnelOverhead = 1 + tagBytes

export function readRelayMessage(link, identity, via, epoch, occupant, content) {
    if (typeof content !== 'string') return
    try {
        link.relayKey ??= getConversationKey(identity.secretKey, link.key)
        const message = JSON.parse(decrypt(content, link.relayKey))
        if (message.from !== link.peer || message.via !== via || message.epoch !== epoch || message.occupant !== occupant
            || !Number.isSafeInteger(message.attempt) || message.attempt < 1 || typeof message.data !== 'string') return
        return message
    } catch {
        return
    }
}

export function createTunnel(link, identity, slot, guest, relay, epoch, occupant) {
    const key = link.relayKey ??= getConversationKey(identity.secretKey, link.key)
    const { attempt, via } = link
    const route = { from: slot, via, epoch, occupant, attempt }
    if (link.planned) route.planned = true
    const packetKey = from => hmac(sha256, key, utf8ToBytes(JSON.stringify({ ...route, from })))
    const outgoing = packetKey(slot)
    const incoming = packetKey(link.peer)
    let sent = 0
    let received = 0

    return {
        sendMessage(data) {
            const content = encrypt(JSON.stringify({ ...route, sequence: sent, data }), key)
            if (!relay.channel.sendRoom({ type: 'relay', guest, content })) {
                throw new Error('Посредник не принял сообщение')
            }
            sent++
        },
        receiveMessage(message) {
            if (message.attempt !== attempt || message.sequence !== received) return
            received++
            this.onMessage?.(message.data)
        },
        sendPacket(data) {
            const packet = new Uint8Array(data.byteLength + tunnelOverhead)
            packet[0] = guest
            packet.set(data instanceof ArrayBuffer ? new Uint8Array(data) : data, 1)
            packet.set(hmac(sha256, outgoing, packet.subarray(0, -tagBytes)), packet.length - tagBytes)
            return relay.channel.sendTransit(packet)
        },
        receivePacket(packet) {
            if (packet.length <= tunnelOverhead) return
            const expected = hmac(sha256, incoming, packet.subarray(0, -tagBytes))
            let difference = 0
            for (let i = 0; i < tagBytes; i++) difference |= packet[packet.length - tagBytes + i] ^ expected[i]
            if (!difference) this.onPacket?.(packet.buffer.slice(1, -tagBytes))
        },
    }
}
