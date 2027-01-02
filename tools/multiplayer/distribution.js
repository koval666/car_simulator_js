import { DistributionFeed, includesOwner, nodeCount, receiptIndex, stepAtTick } from './distributionFeed.js'
import { DeliveryProbe } from './distributionDelivery.js'
import { RtcLink } from './rtcLink.js'

export { canUseForContact, displayAgeMs, maxAgeMs, nodeCount, stateBytes } from './distributionFeed.js'

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.ceil(ms)))
}

function faultSample(from, to, tick, stableIntervals) {
    if (stableIntervals) {
        const sentMs = tick * 1000 / 60
        for (const interval of stableIntervals) {
            if (sentMs >= interval.startMs && sentMs < interval.endMs) return 100
        }
    }

    let value = tick * 256 + from * 16 + to
    value = Math.imul(value ^ (value >>> 16), 0x7feb352d)
    value = Math.imul(value ^ (value >>> 15), 0x846ca68b)
    return ((value ^ (value >>> 16)) >>> 0) % 100
}

class DistributionLinks {
    #links = new Array()
    #routes
    #transport = { reliable: 0, bytes: 0, skipped: 0, peakBufferedAmount: 0 }
    #feed
    #fault
    #metrics
    #pending = new Array()
    #failure
    #start
    #receiveMs = 0
    #midpoint
    #target
    #targetTick
    #profile
    #pauseStartMs
    #agreement
    #paused
    #transportProbe

    constructor({ count, fault, durationMs, target, profile, agreement, paused, transportProbe }, feed, metrics) {
        this.#transportProbe = transportProbe
        this.#paused = paused
        this.#agreement = agreement
        this.#profile = profile
        this.#pauseStartMs = durationMs / 4
        this.#target = target
        this.#midpoint = durationMs * 30 / 1000
        this.#routes = Array.from({ length: count }, () => [])
        this.#feed = feed
        this.#fault = fault
        this.#metrics = metrics
    }

    async connect(signal) {
        let abort
        const cancelled = new Promise((_, reject) => {
            abort = () => reject(signal.reason)
            signal?.addEventListener('abort', abort, { once: true })
        })
        try {
            for (let a = 0; a < nodeCount; a++) {
                const opening = new Array()
                for (let b = a + 1; b < this.#routes.length; b++) {
                    signal?.throwIfAborted()
                    opening.push(this.#openLink(a, b))
                }
                await Promise.race([Promise.all(opening), cancelled])
            }
        } finally {
            signal?.removeEventListener('abort', abort)
        }
        this.#start = this.#transportProbe ? await this.#transportProbe.start() : performance.now()
        return this.#start
    }

    async #openLink(a, b) {
        const link = new RtcLink(a, b, a + '-' + b, this.#transport, this.#receive, this.#transportProbe?.openEndpoint)
        this.#links.push(link)
        this.#routes[a][b] = this.#routes[b][a] = link
        if (this.#transportProbe?.connectPair) await this.#transportProbe.connectPair(link)
        else await link.connect((from, to, description) => description)
    }

    bufferedAmount = (from, to) => this.#routes[from][to].bufferedAmount(from)

    send = (from, to, packet, count) => {
        const host = this.#feed.host
        this.#transport.peakBufferedAmount = 0
        const payload = this.#agreement?.attach(from, to, packet) ?? packet
        if (!this.#routes[from][to].sendSnapshot(from, payload)) {
            this.#metrics.dropped(from, to, 'queue', count, host)
            this.#feed.declineBatch(to, packet, 'queue')
            return false
        }
        if (payload !== packet) this.#agreement.sent()
        this.#metrics.sent(from, to, payload.byteLength, count, this.#transport.peakBufferedAmount, host, packet[0])
        return true
    }

    #receive = (from, to, data) => {
        const start = performance.now()
        try {
            const nowMs = start - this.#start
            const payload = new Float64Array(data)
            const status = this.#agreement?.carriesStatus(from, to) ? payload[payload.length - 1] : null
            const packet = status === null ? payload : payload.subarray(0, -1)
            const host = packet[0] % 2
            this.#metrics.received(from, to, data.byteLength, host, packet[0])
            if (this.#transportProbe?.draining) return

            const batch = this.#feed.isBatch(to, host)
            let releaseMs = batch ? packet[1] : 0
            const tick = Math.floor(packet[0] / 2)
            const fault = this.#fault === 'loss' ? faultSample(from, to, tick, this.#profile?.stableIntervals) : 100
            const targeted = this.#target && (this.#fault !== 'clean' || this.#profile?.partial)
            if (fault < 5 || (targeted && this.#applyFault(from, to, packet, tick))) {
                const count = batch ? (packet.length - 4) / 8 : 1
                this.#metrics.dropped(from, to, 'loss', count, host)
                this.#feed.declineBatch(to, packet, 'loss')
                return
            }
            if (fault < 15) releaseMs = nowMs + 50
            if (this.#profile) releaseMs = Math.max(nowMs, releaseMs) + this.#profile.rttMs / 2

            if (releaseMs > nowMs) this.#pending.push({ from, to, packet, releaseMs, status })
            else this.#feed.receive(from, to, packet, nowMs)
        } catch (error) {
            this.#failure = error
        } finally {
            this.#receiveMs += performance.now() - start
        }
    }

    #applyFault(from, to, packet, tick) {
        const target = this.#target
        const elapsed = tick - this.#midpoint
        if (this.#profile?.partial) {
            return from === target.from && to === 1 && elapsed >= -12 && elapsed < 0
        }
        if (this.#fault === 'return' && from === target.from && elapsed > 0 && elapsed < target.blackoutMs * 60 / 1000) {
            return true
        }

        if (this.#targetTick === undefined && elapsed >= 0 && to === target.to && includesOwner(packet, target.from)) {
            this.#targetTick = tick
            if (this.#fault !== 'ackLoss') {
                this.#metrics.loss?.(from, to, tick)
                return true
            }
        }

        if (this.#fault === 'ackLoss' && from === target.to && to === this.#feed.host) {
            const age = tick - this.#targetTick
            if (age >= 0 && age < 32 && (packet[receiptIndex] & (1 << age))) {
                packet[receiptIndex] &= ~(1 << age)
                this.#metrics.ackLoss?.()
            }
        }
        return false
    }

    deliver(nowMs) {
        if (this.#failure) throw this.#failure
        const receiveMs = this.#receiveMs
        this.#receiveMs = 0
        const elapsed = nowMs - this.#pauseStartMs
        if (this.#profile && elapsed >= 0 && elapsed < this.#profile.pauseMs) return receiveMs

        let waiting = 0
        for (const entry of this.#pending) {
            if (entry.releaseMs > nowMs || this.#paused?.(entry.to, nowMs)) {
                this.#pending[waiting++] = entry
                continue
            }
            this.#feed.receive(entry.from, entry.to, entry.packet, nowMs)
            if (entry.status !== null) {
                this.#agreement.receive(entry.from, entry.to, Math.floor(entry.packet[0] / 2), entry.status, nowMs)
            }
        }
        this.#pending.length = waiting
        return receiveMs
    }

    report() {
        const values = this.#links.map(link => link.rttMs).filter(Number.isFinite)
        const rttMs = values.length ? values.reduce((a, b) => a + b) / values.length : null
        const result = { links: this.#links.length, rttMs }
        if (!this.#profile) return result

        const delivery = { ...this.#metrics.delivery.report(), pending: this.#pending.length }
        if (this.#profile.partial) return { ...result, delivery, partial: this.#metrics.delivery.partialReport() }
        return { ...result, delivery }
    }

    async receivedTransportBytes() {
        const bytes = await Promise.all(this.#links.map(link => link.receivedTransportBytes()))
        return bytes.reduce((sum, value) => sum + value, 0)
    }

    close() {
        for (const link of this.#links) link.close()
    }
}

export async function runDistribution(settings) {
    const { count, fault, durationMs, sample, signal, onProgress, migrate = true, profile, transportProbe } = settings
    const minimum = !migrate && !profile && (settings.measureTransport || transportProbe) ? 2 : 5
    if (!Number.isInteger(count) || count < minimum || count > 16) {
        throw new RangeError(`Нужно от ${minimum} до 16 машин`)
    }
    const metrics = profile ? { ...settings.metrics, delivery: new DeliveryProbe(settings) } : settings.metrics
    const feed = new DistributionFeed(settings, metrics)
    const links = new DistributionLinks(settings, feed, metrics)
    const totalTicks = Math.ceil(durationMs * 60 / 1000)
    let nextTick = 0
    let skipped = 0
    let progressMs = 0

    try {
        const start = await links.connect(signal)
        while (true) {
            signal?.throwIfAborted()
            const before = performance.now()
            const nowMs = before - start
            if (nowMs >= durationMs) break
            if (transportProbe?.due(nowMs)) {
                await transportProbe.sample(feed.host, start, nowMs, skipped)
                continue
            }

            const tick = Math.floor(nowMs * 60 / 1000)
            if (tick < nextTick) {
                await wait(Math.min(durationMs, nextTick * 1000 / 60) - nowMs)
                continue
            }
            skipped += tick - nextTick
            nextTick = tick + 1

            const receiveMs = links.deliver(nowMs)
            if (migrate && feed.host === 0 && nowMs >= durationMs / 2) feed.switchHost(nowMs, fault)
            const step = stepAtTick(tick, 60)
            feed.sample(tick, step, sample, nowMs, settings.agreement)
            metrics.tick(nowMs, step, feed.host)
            feed.publish(tick, nowMs, links.send, links.bufferedAmount)
            metrics.work(performance.now() - before + receiveMs)
            if (nowMs >= progressMs) {
                onProgress?.(nowMs / durationMs)
                progressMs = nowMs + 200
            }
            const deadline = Math.min(durationMs, nextTick * 1000 / 60)
            await wait(start + deadline - performance.now())
        }

        skipped += totalTicks - nextTick
        const elapsedMs = performance.now() - start
        const drainTicks = profile ? Math.ceil((profile.rttMs / 2 + 100) * 60 / 1000) : 6
        for (let i = 0; i < drainTicks; i++) {
            await wait(1000 / 60)
            signal?.throwIfAborted()
            links.deliver(performance.now() - start)
        }
        if (transportProbe) {
            await transportProbe.sample(feed.host, start, elapsedMs, skipped)
            await transportProbe.observeLateMessages()
            if (transportProbe.draining) links.deliver(performance.now() - start)
        }
        onProgress?.(1)
        const result = { ...links.report(), elapsedMs, skipped }
        if (transportProbe) result.startedAtMs = performance.timeOrigin + start
        if (settings.measureTransport) result.receivedBytes = await links.receivedTransportBytes()
        return result
    } finally {
        links.close()
    }
}
