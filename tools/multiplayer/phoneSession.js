import { createCheckInvitation, refreshSeconds } from './directory.js'
import { createLiveLink } from './liveLink.js'
import { candidateLimit, nowSeconds, openSignalPeer, pairIceServers } from './nostr.js'
import { createPhoneReport, createReportExchange } from './phoneReport.js'

const relayTimeoutMs = 15000
const negotiationMs = 45000
const hostResponseMs = 90000
const measurementMs = 30000

export function startPhoneSession({ side, role, network, relayUrl, stunUrl, checkId, onStage, onResult }) {
    const invitation = createCheckInvitation(checkId)
    const iceServers = pairIceServers(relayUrl, stunUrl)
    const controller = new AbortController()
    const { signal } = controller
    let relayMs, publishMs, searchMs, signalingMs, directMs
    let descriptionMs, confirmationMs, ice, preparation, stageStart
    let stage, timer, refresh, peer, link, host, pendingOffer
    let partner, attempt, proof, gatheringStart
    let remoteReady = false
    let localReady = false
    let signalingStart, directStart, metrics, report, phoneReport
    const incoming = new Map()
    const outgoing = new Map()
    const exchange = createReportExchange({
        side,
        sendEvent: data => link.sendEvent(data),
        onPhoneReport: value => { phoneReport = value }
    })

    function changeStage(next, timeout = 0) {
        clearTimeout(timer)
        stage = next
        stageStart = performance.now()
        if (timeout) timer = setTimeout(() => finish(next, { code: 'timeout' }), timeout)
        onStage(next)
    }

    function makeReport(failure = null, code = '') {
        if (ice && gatheringStart !== undefined) ice.gatheringMs ??= performance.now() - gatheringStart
        const stages = { relayMs, publishMs, searchMs, descriptionMs, confirmationMs, signalingMs, directMs }
        const diagnostic = code && {
            step: stage === 'prepare' ? preparation : stage,
            code, elapsedMs: performance.now() - stageStart
        }
        return createPhoneReport({ side, role, network, stun: !!stunUrl, stages, ice, metrics, failure, diagnostic })
    }

    function finish(failure, { code = '', delivered = false } = {}) {
        if (signal.aborted) return
        clearTimeout(timer)
        clearInterval(refresh)
        controller.abort()
        exchange.close()
        link?.close()
        onResult({ report: report ?? makeReport(failure, code), phoneReport, delivered })
    }

    async function completeMeasurement() {
        try {
            metrics = await link.finishMetrics()
            if (signal.aborted) return
            report = makeReport()
            changeStage('delivery')
            const delivered = await exchange.deliver(report)
            finish(null, { delivered: delivered === true })
        } catch {
            finish('interrupted')
        }
    }

    function startMeasurement() {
        if (stage === 'sending') waitForDirectLink()
        directMs = performance.now() - directStart
        changeStage('measuring')
        peer.close()
        timer = setTimeout(completeMeasurement, measurementMs)
    }

    function openLink(sender, id) {
        partner = sender
        attempt = id
        for (const [key, item] of incoming) {
            if (item.sender !== partner || item.attempt !== attempt) incoming.delete(key)
        }
        ice = { complete: false, host: 0, srflx: 0, confirmed: 0, sendErrors: 0, applied: 0, applyErrors: 0 }
        clearInterval(refresh)
        changeStage('prepare', negotiationMs)
        signalingStart = stageStart
        preparation = 'createEndpoint'
        link = createLiveLink({
            role, iceServers,
            onMetrics: value => { metrics = value },
            onReady: startMeasurement,
            onClose(_reason, code) {
                if (stage === 'measuring' || stage === 'delivery') return finish('interrupted')
                finish(stage === 'direct' ? 'direct' : 'linkFailed', { code })
            },
            onEvent(data) {
                try {
                    exchange.receive(JSON.parse(data))
                } catch {
                    finish('interrupted')
                }
            }
        })
    }

    function waitForDirectLink() {
        directStart ??= performance.now()
        signalingMs = directStart - signalingStart
        changeStage('direct', negotiationMs)
    }

    async function sendCandidate(candidate) {
        try {
            await peer.send(partner, { roomId: host, attempt, proof, candidate })
            ice.confirmed++
        } catch {
            if (!signal.aborted && directMs === undefined) ice.sendErrors++
        }
    }

    async function applyCandidate(candidate) {
        try {
            await link.pc.addIceCandidate(candidate)
            ice.applied++
        } catch {
            if (!signal.aborted) ice.applyErrors++
        }
    }

    function receiveCandidate(sender, message) {
        if (signal.aborted || directMs !== undefined || message.roomId !== host) return
        if (partner) {
            if (sender !== partner || message.attempt !== attempt) return
        } else if (stage !== 'publish' && stage !== 'guest') return
        if (role === 'host' && message.proof !== invitation.guestProof(host, sender, message.attempt)) return

        const { candidate } = message
        const key = `${sender}/${message.attempt}/${candidate.candidate}`
        if (incoming.size >= candidateLimit || incoming.has(key)) return
        incoming.set(key, { sender, attempt: message.attempt, candidate })
        if (remoteReady) applyCandidate(candidate)
    }

    async function applyDescription(description) {
        await link.pc.setRemoteDescription(description)
        signal.throwIfAborted()
        remoteReady = true
        for (const item of incoming.values()) applyCandidate(item.candidate)
    }

    async function prepareDescription() {
        preparation = 'setLocalDescription'
        const { pc } = link
        const description = role === 'guest' ? await pc.createOffer() : await pc.createAnswer()
        signal.throwIfAborted()

        gatheringStart = performance.now()
        pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState !== 'complete') return
            ice.complete = true
            ice.gatheringMs = performance.now() - gatheringStart
            if (!outgoing.size && directMs === undefined) finish('noCandidates')
        }, { signal })
        pc.addEventListener('icecandidateerror', ({ errorCode }) => {
            ice.errorCode ??= errorCode
        }, { signal })
        pc.addEventListener('icecandidate', ({ candidate }) => {
            if (!candidate?.candidate || outgoing.has(candidate.candidate)) return
            if (candidate.type === 'host' || candidate.type === 'srflx') ice[candidate.type]++
            if (directMs !== undefined || outgoing.size >= candidateLimit) return
            const value = candidate.toJSON()
            outgoing.set(candidate.candidate, value)
            if (localReady) sendCandidate(value)
        }, { signal })

        await pc.setLocalDescription(description)
        signal.throwIfAborted()
        descriptionMs = performance.now() - signalingStart
        return description
    }

    async function sendDescription(description) {
        changeStage('sending')
        const start = performance.now()
        if (role === 'host') directStart = start

        try {
            const confirmation = peer.send(partner, { roomId: host, attempt, proof, description })
            localReady = true
            for (const candidate of outgoing.values()) sendCandidate(candidate)
            await confirmation
        } catch (error) {
            if (stage !== 'sending') return
            const failure = ['sendTimeout', 'rejected', 'sending'].includes(error.code) ? error.code : 'prepare'
            return finish(failure)
        }

        if (signal.aborted) return
        confirmationMs = performance.now() - start
        if (stage !== 'sending') return
        if (role === 'host') waitForDirectLink()
        else changeStage('host', hostResponseMs)
    }

    async function receiveSignal(sender, message) {
        if (signal.aborted || message.roomId !== host) return
        const { description } = message
        try {
            if (role === 'host') {
                if (stage !== 'guest' && stage !== 'publish' || description.type !== 'offer'
                    || message.proof !== invitation.guestProof(host, sender, message.attempt)) return
                if (stage === 'publish') {
                    pendingOffer ??= { sender, message }
                    return
                }
                openLink(sender, message.attempt)
                preparation = 'setRemoteDescription'
                await applyDescription(description)
                const answer = await prepareDescription()
                await sendDescription(answer)
            } else {
                if (stage !== 'host' && stage !== 'sending' || sender !== host
                    || message.attempt !== attempt || description.type !== 'answer') return
                changeStage('signaling', negotiationMs)
                await applyDescription(description)
                waitForDirectLink()
            }
        } catch (error) {
            if (directMs === undefined) finish(stage === 'prepare' ? 'prepare' : 'signaling', { code: error?.name ?? 'unknown' })
        }
    }

    async function publishAndWaitForGuest() {
        host = peer.identity.publicKey
        changeStage('publish')
        const start = performance.now()
        await peer.publish(invitation.sign(peer.identity, nowSeconds()))
        signal.throwIfAborted()
        publishMs = performance.now() - start
        changeStage('guest', side === 'pc' ? 180000 : 90000)
        if (pendingOffer) return receiveSignal(pendingOffer.sender, pendingOffer.message)

        refresh = setInterval(() => {
            peer.publish(invitation.sign(peer.identity, nowSeconds())).catch(() => {
                if (stage === 'guest') finish('publish')
            })
        }, refreshSeconds * 1000)
    }

    async function findHost() {
        changeStage('search', side === 'pc' ? 180000 : 60000)
        const start = performance.now()
        host = await peer.waitForHost(invitation)
        signal.throwIfAborted()
        searchMs = performance.now() - start
        openLink(host, crypto.randomUUID())
        proof = invitation.guestProof(host, peer.identity.publicKey, attempt)
        const offer = await prepareDescription()
        await sendDescription(offer)
    }

    async function start() {
        changeStage('relay')
        const start = performance.now()
        try {
            peer = await openSignalPeer(relayUrl, receiveSignal, {
                signal, relayTimeoutMs, onCandidate: receiveCandidate,
                onConnected: () => { relayMs = performance.now() - start },
                onDisconnect: relayConnected => {
                    if (stage === 'signaling' || signalingMs !== undefined) return
                    finish(relayConnected ? 'subscription' : 'disconnected')
                }
            })
            signal.throwIfAborted()
            if (role === 'host') await publishAndWaitForGuest()
            else await findHost()
        } catch (error) {
            if (directMs !== undefined) return
            if (relayMs === undefined) finish('relay')
            else if (stage === 'prepare') finish(stage, { code: error?.name ?? 'unknown' })
            else if (stage === 'publish' || stage === 'search') finish(stage)
            else finish('subscription')
        }
    }

    start()
    return { cancel: () => finish('canceled') }
}
