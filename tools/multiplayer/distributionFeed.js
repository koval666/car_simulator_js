import { stepsPerSecond } from '../../src/simulation/clock'
import { closestDistanceSquared, nextBand, periods } from './distributionRates.js'
import { ForwardBudget } from './forwardBudget.js'

export const stepMs = 1000 / stepsPerSecond
export const nodeCount = 3
export const stateBytes = 64
const words = stateBytes / Float64Array.BYTES_PER_ELEMENT
export const receiptIndex = 1 + words
const batchHeader = 4
const headerBytes = batchHeader * Float64Array.BYTES_PER_ELEMENT
export const maxAgeMs = 250
export const displayAgeMs = 500
const receiptRange = 2 ** 32
const distantPeriod = periods.at(-1)
const retryDelay = 15

export function stepAtTick(tick, hz) {
    return Math.floor(tick * stepsPerSecond / hz)
}

export function batchWords(count) {
    return batchHeader + words * (count - 1)
}

function distanceSquared(a, b) {
    const dx = a[4] - b[4]
    const dz = a[5] - b[5]
    const vx = a[6] - b[6]
    const vz = a[7] - b[7]
    return closestDistanceSquared(dx, dz, vx, vz)
}

export function canUseForContact(sourceMs, nowMs) {
    return nowMs - sourceMs <= maxAgeMs
}

function fresh(state, nowMs) {
    return state[2] > 0 && canUseForContact(state[3] * stepMs, nowMs)
}

function priority(a, b) {
    return a.band - b.band || a.sentTick - b.sentTick
}

function byDeadline(a, b) {
    return Math.min(a.dueTick, a.retryTick) - Math.min(b.dueTick, b.retryTick) || priority(a, b)
}

export function includesOwner(packet, owner) {
    for (let i = batchHeader; i < packet.length; i += words) {
        if (packet[i] === owner) return true
    }
    return false
}

class Receipts {
    #pending = new Array()
    #repeated = new Array()

    record(tick, owners) {
        this.#pending.push({ tick, owners })
    }

    takeMask(tick) {
        if (!this.#pending.length && !this.#repeated.length) return 0

        let mask = 0
        let partial = 0
        for (const batch of [this.#pending, this.#repeated]) {
            for (const received of batch) {
                const age = tick - received.tick
                if (age < 0 || age >= 32) continue
                if (!received.owners) mask |= 1 << age
                else if (!partial) partial = received.owners * 32 + age
            }
        }
        const spare = this.#repeated
        this.#repeated = this.#pending
        this.#pending = spare
        this.#pending.length = 0
        return partial * receiptRange + (mask >>> 0)
    }
}

class Recipient {
    #routes
    #id
    #due = new Array()
    #packet
    #budget
    #rates
    #freeMs = 0
    #bytesPerMs
    #recovery

    constructor(id, count, congested, recovery) {
        this.#recovery = recovery
        this.#id = id
        this.#routes = Array.from({ length: count }, (_, owner) => ({
            owner, band: 0, sentTick: -1, sequence: 0, dueTick: 0, retryTick: Infinity
        }))
        this.#packet = new Float64Array(batchWords(count))
        this.#budget = new ForwardBudget(this.#packet.byteLength, headerBytes + stateBytes, stateBytes)
        this.#rates = new Uint8Array(this.#packet.buffer, 16, count)
        this.#bytesPerMs = congested ? this.#packet.byteLength * 60 * 0.55 / 1000 : 0
    }

    acknowledge(tick, receipt, nowMs, delivery) {
        const partial = Math.floor(receipt / receiptRange)
        const partialAge = partial & 31
        const owners = partial >>> 5
        for (const route of this.#routes) {
            if (route.retryTick === Infinity) continue

            const age = tick - route.sentTick
            if (age < 0 || age >= 32) continue
            const complete = receipt & (1 << age)
            if (!complete && !(age === partialAge && (owners & (1 << route.owner)))) continue

            route.retryTick = Infinity
            delivery?.cancelled(this.#id, route.sentTick, route.owner, nowMs)
        }
        delivery?.acknowledged(this.#id, tick, receipt | (partial ? 1 << partialAge : 0), nowMs)
    }

    adjust(owner, distance) {
        const route = this.#routes[owner]
        const band = nextBand(route.band, distance)
        if (route.band === band) return

        route.band = band
        route.dueTick = 0
    }

    forward(states, tick, nowMs, host, send, metrics, queued) {
        const due = this.#due
        due.length = 0
        for (const route of this.#routes) {
            if (route.owner === this.#id || (tick < route.dueTick && tick < route.retryTick)) continue
            const state = states[route.owner]
            if (fresh(state, nowMs) && state[2] > route.sequence) due.push(route)
        }

        const capacity = this.#budget.capacity(queued)
        if (due.length > capacity) {
            if (capacity) due.sort((a, b) => Number(b.owner === host) - Number(a.owner === host) || byDeadline(a, b))
            this.#declineExcess(capacity, 'budget', host, metrics, states, nowMs)
        }
        if (!due.length) return

        let releaseMs = 0
        if (this.#bytesPerMs) {
            const startMs = Math.max(nowMs, this.#freeMs)
            const bytes = (nowMs + 2000 / 60 - startMs) * this.#bytesPerMs
            const simulated = Math.max(0, Math.floor((bytes - headerBytes) / stateBytes))
            if (due.length > simulated) {
                if (simulated) due.sort(priority)
                this.#declineExcess(simulated, 'congested', host, metrics, states, nowMs)
                if (!due.length) return
            }
            releaseMs = startMs + (headerBytes + due.length * stateBytes) / this.#bytesPerMs
        }

        const count = due.length
        this.#packet[0] = tick * 2 + host
        this.#packet[1] = releaseMs
        for (let i = 0; i < count; i++) {
            const { owner, band } = due[i]
            this.#rates[owner] = 60 / periods[band]
            this.#packet.set(states[owner], batchHeader + i * words)
        }
        const packet = this.#packet.subarray(0, batchHeader + count * words)
        if (!send(host, this.#id, packet, count)) return

        if (releaseMs) {
            this.#freeMs = releaseMs
            metrics.queued(host, this.#id, Math.ceil((releaseMs - nowMs) * this.#bytesPerMs), host)
        }
        for (let i = 0; i < count; i++) {
            const route = due[i]
            const period = periods[route.band]
            const retry = tick < route.dueTick
            if (period === distantPeriod) {
                metrics.delivery?.sent(this.#id, tick, nowMs, route.owner, retry ? route.sentTick : tick)
            }
            route.sentTick = tick
            route.sequence = states[route.owner][2]
            if (retry) {
                route.retryTick = Infinity
                metrics.retry?.(host, this.#id, route.owner, tick)
            } else {
                route.dueTick = tick + period
                route.retryTick = this.#recovery && period === distantPeriod ? tick + retryDelay : Infinity
            }
        }
    }

    #declineExcess(capacity, reason, host, metrics, states, nowMs) {
        const due = this.#due
        metrics.dropped(host, this.#id, reason, due.length - capacity, host)
        if (metrics.declined) {
            for (let i = capacity; i < due.length; i++) {
                const owner = due[i].owner
                metrics.declined(this.#id, owner, reason, nowMs, states[owner][3] * stepMs)
            }
        }
        due.length = capacity
    }
}

export class DistributionFeed {
    #owners
    #states
    #recipients
    #adaptive
    #hostOnly
    #reserveRoutes
    #reservePeriod
    #reserveStartMs = 0
    #recovery
    #receipts
    #withReceipt = new Float64Array(2 + words)
    #changed = new Set()
    #nextUpdate = 0
    #metrics
    host = 0

    #displayLimit
    #selective

    constructor({ count, mode, fault, recovery = false, display = false, selective = false, reserveRates, reserveHz },
        metrics) {

        this.#displayLimit = display ? displayAgeMs : maxAgeMs
        this.#selective = selective
        this.#recovery = recovery
        this.#metrics = metrics
        this.#adaptive = mode === 'adaptive'
        this.#hostOnly = reserveRates === 'host-only'
        this.#owners = Array.from({ length: count }, () => new Float64Array(1 + words))
        if (reserveRates === 'adaptive') {
            this.#reserveRoutes = this.#owners.map(() => Array(nodeCount))
            this.#reservePeriod = 60 / reserveHz
        }
        this.#states = Array.from({ length: count }, (_, id) =>
            Array.from({ length: count }, (_, owner) =>
                id === owner ? this.#owners[id].subarray(1) : new Float64Array(words)))
        this.#recipients = this.#createRecipients(fault)
        this.#receipts = this.#recovery ? this.#owners.map(() => new Receipts()) : []
    }

    isBatch(to, host) {
        return this.#hostOnly ? to !== host : to >= nodeCount
    }

    #createRecipients(fault) {
        return this.#owners.map((_, id) => this.isBatch(id, this.host)
            ? new Recipient(id, this.#owners.length, fault === 'congested', this.#recovery) : null)
    }

    switchHost(nowMs, fault) {
        this.host = 1
        if (this.#hostOnly) {
            // В кэше бывшего резерва остались снимки от прежнего хоста. Не пересылаем их повторно.
            for (const [owner, state] of this.#states[this.host].entries()) {
                if (owner !== this.host) state.fill(0)
            }
        }
        this.#reserveStartMs = nowMs
        this.#reserveRoutes?.forEach(routes => routes.fill(undefined))
        this.#recipients = this.#createRecipients(fault)
        this.#receipts = this.#recovery ? this.#owners.map(() => new Receipts()) : []
        this.#nextUpdate = 0
        this.#metrics.switched(nowMs, this.host)
    }

    sample(tick, step, sample, nowMs, agreement) {
        for (let id = 0; id < this.#owners.length; id++) {
            const { x, z, vx, vz, appearance = 1 } = sample(id, step)
            const packet = this.#owners[id]
            packet[0] = tick * 2 + this.host
            packet[1] = id
            packet[2] = appearance
            packet[3] = tick + 1
            packet[4] = step
            packet[5] = x
            packet[6] = z
            packet[7] = vx
            packet[8] = vz
        }

        if (agreement) {
            agreement.update(tick, nowMs, this.#states[this.host],
                this.#states[agreement.from], this.#states[agreement.to])
        }
    }

    #updateRates(states, nowMs, regular) {
        for (let id = 1; id < states.length; id++) {
            for (let other = 0; other < id; other++) {
                if (!this.#recipients[id] && !this.#recipients[other]) continue
                if (!regular && !this.#changed.has(id) && !this.#changed.has(other)) continue
                const a = states[id]
                const b = states[other]
                const distance = fresh(a, nowMs) && fresh(b, nowMs) ? distanceSquared(a, b) : 0
                this.#recipients[id]?.adjust(other, distance)
                this.#recipients[other]?.adjust(id, distance)
            }
        }
    }

    #sendToReserve(from, to, tick, nowMs, send) {
        const sender = this.#states[from][from]
        const reserve = this.#states[from][to]
        const routes = this.#reserveRoutes[from]
        let route = routes[to]
        if (!route || route.sender !== sender[1] || route.reserve !== reserve[1]) {
            route = routes[to] = { sender: sender[1], reserve: reserve[1], band: 0, sentTick: -1 }
        }

        const known = fresh(reserve, nowMs) && reserve[3] * stepMs >= this.#reserveStartMs
        if (!known && route.band) this.#metrics.reserveFallback()
        const distance = known ? distanceSquared(sender, reserve) : 0
        route.band = Math.min(2, nextBand(route.band, distance))
        const period = route.band === 2 ? this.#reservePeriod : periods[route.band]
        // Шаг 7 взаимно прост со всеми периодами, чтобы разнести отправки разных машин по тактам.
        const phase = (route.sentTick + 7 * from + to) % period
        if (route.sentTick >= 0 && tick < route.sentTick + period - phase) return
        if (send(from, to, this.#owners[from], 1)) route.sentTick = tick
    }

    publish(tick, nowMs, send, bufferedAmount) {
        for (let from = 0; from < this.#owners.length; from++) {
            const packet = this.#owners[from]
            const mask = this.#receipts[from]?.takeMask(tick)
            for (let to = 0; to < Math.min(nodeCount, this.#owners.length); to++) {
                if (from === to || (this.#hostOnly && to !== this.host)) continue

                if (this.#reserveRoutes && from !== this.host && to !== this.host) {
                    this.#sendToReserve(from, to, tick, nowMs, send)
                } else if (to === this.host && mask) {
                    this.#withReceipt.set(packet)
                    this.#withReceipt[receiptIndex] = mask
                    if (send(from, to, this.#withReceipt, 1)) {
                        this.#metrics.ack?.(Float64Array.BYTES_PER_ELEMENT)
                        this.#metrics.delivery?.sentReceipt(Float64Array.BYTES_PER_ELEMENT)
                    }
                } else {
                    send(from, to, packet, 1)
                }
            }
        }

        const states = this.#states[this.host]
        if (this.#adaptive && (tick >= this.#nextUpdate || this.#changed.size)) {
            const regular = tick >= this.#nextUpdate
            this.#updateRates(states, nowMs, regular)
            if (regular) this.#nextUpdate = tick + 6
            this.#changed.clear()
        }
        for (let id = 0; id < states.length; id++) {
            if (!this.#recipients[id]) continue
            const queued = bufferedAmount(this.host, id)
            this.#recipients[id].forward(states, tick, nowMs, this.host, send, this.#metrics, queued)
        }
    }

    declineBatch(to, packet, reason, nowMs) {
        if (!this.#metrics.declined || !this.isBatch(to, packet[0] % 2)) return

        for (let i = batchHeader; i < packet.length; i += words) {
            this.#metrics.declined(to, packet[i], reason, nowMs, packet[i + 3] * stepMs)
        }
    }

    receive(from, to, packet, nowMs) {
        const batch = this.isBatch(to, packet[0] % 2)
        if (packet[0] % 2 !== this.host || (batch && from !== this.host)) {
            this.#metrics.rejected(to, 'generation', this.host)
            this.declineBatch(to, packet, 'generation', nowMs)
            return
        }

        const tick = Math.floor(packet[0] / 2)
        if (to === this.host && packet.length === 2 + words) {
            this.#recipients[from].acknowledge(tick, packet[receiptIndex], nowMs, this.#metrics.delivery)
        }

        const rates = batch ? new Uint8Array(packet.buffer, 16, this.#owners.length) : null
        const declined = batch ? this.#metrics.declined : null
        const end = batch ? packet.length : 1 + words
        let distant = 0
        let accepted = 0
        for (let i = batch ? batchHeader : 1; i < end; i += words) {
            const owner = packet[i]
            if (owner === to || (!batch && owner !== from)) continue

            const latest = this.#states[to][owner]
            const appearance = packet[i + 1]
            const sequence = packet[i + 2]
            const sourceMs = packet[i + 3] * stepMs
            const rate = rates?.[owner] ?? 60
            const slow = rate === 60 / distantPeriod
            if (slow) {
                distant |= 1 << owner
                this.#metrics.delivery?.observed(to, tick, owner, nowMs - sourceMs)
            }
            if (appearance < latest[1]) {
                this.#metrics.rejected(to, 'appearance', this.host)
                declined?.(to, owner, 'appearance', nowMs, sourceMs)
            } else if (appearance === latest[1] && sequence === latest[2]) {
                this.#metrics.rejected(to, 'duplicate', this.host)
                declined?.(to, owner, 'duplicate', nowMs, sourceMs)
            } else if (sequence < latest[2] || nowMs - sourceMs > (batch ? this.#displayLimit : maxAgeMs)) {
                this.#metrics.rejected(to, 'late', this.host)
                declined?.(to, owner, sequence < latest[2] ? 'sequence' : 'age', nowMs, sourceMs)
            } else {
                if (this.#recovery && to === this.host && latest[1] && latest[1] !== appearance) {
                    this.#changed.add(owner)
                }
                for (let j = 0; j < words; j++) latest[j] = packet[i + j]
                const contactEligible = canUseForContact(sourceMs, nowMs)
                if (!contactEligible) this.#metrics.delivery?.displayed()
                if (slow) {
                    accepted |= 1 << owner
                    this.#metrics.delivery?.accepted(to, tick, owner, nowMs)
                }
                this.#metrics.accepted(to, owner, sourceMs, 1000 / rate, this.host, nowMs, latest, contactEligible)
            }
        }
        if (accepted) {
            const partial = accepted !== distant
            if (partial) this.#metrics.delivery?.partialBatch()
            this.#receipts[to]?.record(tick, partial && this.#selective ? accepted : 0)
        }
    }
}
