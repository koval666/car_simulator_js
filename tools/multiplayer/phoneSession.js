import { createCheckInvitation, refreshSeconds } from './directory.js'
import { createLiveLink } from './liveLink.js'
import { nowSeconds, openSignalPeer, pairIceServers } from './nostr.js'
import { createPhoneReport, createReportExchange } from './phoneReport.js'

const negotiationMs = 15000
const measurementMs = 30000

export function startPhoneSession({ side, role, network, relayUrl, stunUrl, checkId, onStage, onResult }) {
    const invitation = createCheckInvitation(checkId)
    const iceServers = pairIceServers(relayUrl, stunUrl)
    const waitMs = side === 'pc' ? 180000 : 20000
    const controller = new AbortController()
    const { signal } = controller
    let relayMs, publishMs, searchMs, signalingMs, directMs
    let stage, timer, refresh, peer, link, host, attempt, pendingOffer
    let signalingStart, directStart, metrics, report, phoneReport
    const exchange = createReportExchange({
        side,
        sendEvent: data => link.sendEvent(data),
        onPhoneReport: value => { phoneReport = value }
    })

    function changeStage(next, timeout = 0) {
        clearTimeout(timer)
        stage = next
        if (timeout) timer = setTimeout(() => finish(next), timeout)
        onStage(next)
    }

    function makeReport(failure = null) {
        const stages = { relayMs, publishMs, searchMs, signalingMs, directMs }
        return createPhoneReport({ side, role, network, stun: !!stunUrl, stages, metrics, failure })
    }

    function finish(failure, delivered = false) {
        if (signal.aborted) return
        clearTimeout(timer)
        clearInterval(refresh)
        controller.abort()
        exchange.close()
        link?.close()
        onResult({ report: report ?? makeReport(failure), phoneReport, delivered })
    }

    async function completeMeasurement() {
        try {
            metrics = await link.finishMetrics()
            if (signal.aborted) return
            report = makeReport()
            changeStage('delivery')
            const delivered = await exchange.deliver(report)
            finish(null, delivered === true)
        } catch {
            finish('interrupted')
        }
    }

    function startMeasurement() {
        directMs = performance.now() - directStart
        changeStage('measuring')
        peer.close()
        timer = setTimeout(completeMeasurement, measurementMs)
    }

    function openLink() {
        clearInterval(refresh)
        changeStage('signaling', negotiationMs)
        signalingStart = performance.now()
        link = createLiveLink({
            role, iceServers,
            onMetrics: value => { metrics = value },
            onReady: startMeasurement,
            onClose: () => finish(stage === 'measuring' || stage === 'delivery' ? 'interrupted' : stage),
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
        directStart = performance.now()
        signalingMs = directStart - signalingStart
        changeStage('direct', negotiationMs)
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
                openLink()
                await link.pc.setRemoteDescription(description)
                const answer = await link.describe()
                signal.throwIfAborted()
                waitForDirectLink()
                await peer.send(sender, { roomId: host, attempt: message.attempt, description: answer })
            } else {
                if (stage !== 'host' || sender !== host || message.attempt !== attempt || description.type !== 'answer') return
                changeStage('signaling', negotiationMs)
                await link.pc.setRemoteDescription(description)
                signal.throwIfAborted()
                waitForDirectLink()
            }
        } catch {
            if (directMs === undefined) finish('signaling')
        }
    }

    async function publishAndWaitForGuest() {
        host = peer.identity.publicKey
        changeStage('publish')
        const start = performance.now()
        await peer.publish(invitation.sign(peer.identity, nowSeconds()))
        signal.throwIfAborted()
        publishMs = performance.now() - start
        changeStage('guest', waitMs)
        if (pendingOffer) return receiveSignal(pendingOffer.sender, pendingOffer.message)

        refresh = setInterval(() => {
            peer.publish(invitation.sign(peer.identity, nowSeconds())).catch(() => {
                if (stage === 'guest') finish('publish')
            })
        }, refreshSeconds * 1000)
    }

    async function findHost() {
        changeStage('search', waitMs)
        const start = performance.now()
        host = await peer.waitForHost(invitation)
        signal.throwIfAborted()
        searchMs = performance.now() - start
        openLink()
        const description = await link.describe()
        signal.throwIfAborted()
        attempt = crypto.randomUUID()
        const proof = invitation.guestProof(host, peer.identity.publicKey, attempt)
        changeStage('host', negotiationMs)
        await peer.send(host, { roomId: host, attempt, description, proof })
    }

    async function start() {
        changeStage('relay')
        const start = performance.now()
        try {
            peer = await openSignalPeer(relayUrl, receiveSignal, {
                signal,
                onConnected: () => { relayMs = performance.now() - start },
                onDisconnect: relayConnected => {
                    if (signalingMs === undefined) finish(relayConnected ? 'signaling' : 'disconnected')
                }
            })
            signal.throwIfAborted()
            if (role === 'host') await publishAndWaitForGuest()
            else await findHost()
        } catch {
            if (directMs !== undefined) return
            if (relayMs === undefined) finish('relay')
            else if (stage === 'publish' || stage === 'search') finish(stage)
            else finish('signaling')
        }
    }

    start()
    return { cancel: () => finish('canceled') }
}
