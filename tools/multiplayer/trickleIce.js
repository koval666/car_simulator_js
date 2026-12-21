import { candidateLimit } from './nostr.js'

export function createTrickleIce(signal, sendCandidate, onNoCandidates) {
    const incoming = new Map()
    const outgoing = new Map()
    const stats = { complete: false, host: 0, srflx: 0, confirmed: 0, sendErrors: 0, applied: 0, applyErrors: 0 }
    let pc, partner, attempt, gatheringStart
    let remoteReady = false
    let localReady = false
    let stopped = false

    function selectPeer(connection, sender, id) {
        pc = connection
        partner = sender
        attempt = id
        for (const [key, item] of incoming) {
            if (item.sender !== partner || item.attempt !== attempt) incoming.delete(key)
        }
    }

    async function send(candidate) {
        try {
            await sendCandidate(candidate)
            stats.confirmed++
        } catch {
            if (!signal.aborted && !stopped) stats.sendErrors++
        }
    }

    async function apply(candidate) {
        try {
            await pc.addIceCandidate(candidate)
            stats.applied++
        } catch {
            if (!signal.aborted) stats.applyErrors++
        }
    }

    function receive(sender, message) {
        if (signal.aborted || stopped || partner && (sender !== partner || message.attempt !== attempt)) return

        const { candidate } = message
        const key = `${sender}/${message.attempt}/${candidate.candidate}`
        if (incoming.size >= candidateLimit || incoming.has(key)) return
        incoming.set(key, { sender, attempt: message.attempt, candidate })
        if (remoteReady) apply(candidate)
    }

    async function applyDescription(description) {
        await pc.setRemoteDescription(description)
        signal.throwIfAborted()
        remoteReady = true
        for (const item of incoming.values()) apply(item.candidate)
    }

    async function prepareDescription(role) {
        const description = role === 'guest' ? await pc.createOffer() : await pc.createAnswer()
        signal.throwIfAborted()
        gatheringStart = performance.now()
        pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState !== 'complete') return
            stats.complete = true
            stats.gatheringMs = performance.now() - gatheringStart
            if (!outgoing.size && !stopped) onNoCandidates()
        }, { signal })
        pc.addEventListener('icecandidateerror', ({ errorCode }) => {
            stats.errorCode ??= errorCode
        }, { signal })
        pc.addEventListener('icecandidate', ({ candidate }) => {
            if (!candidate?.candidate || outgoing.has(candidate.candidate)) return
            if (candidate.type === 'host' || candidate.type === 'srflx') stats[candidate.type]++
            if (stopped || outgoing.size >= candidateLimit) return
            const value = candidate.toJSON()
            outgoing.set(candidate.candidate, value)
            if (localReady) send(value)
        }, { signal })

        await pc.setLocalDescription(description)
        signal.throwIfAborted()
        return description
    }

    function sendCandidates() {
        localReady = true
        for (const candidate of outgoing.values()) send(candidate)
    }

    function stop() {
        stopped = true
    }

    function report() {
        if (gatheringStart !== undefined) stats.gatheringMs ??= performance.now() - gatheringStart
        return stats
    }

    return { selectPeer, receive, applyDescription, prepareDescription, sendCandidates, stop, report }
}
