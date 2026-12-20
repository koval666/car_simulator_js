import { RtcLink } from './rtcLink.js'

const host = 1
const interruptedPeer = 5
const snapshotAgeLimitMs = 250

function pair(a, b) {
    return a < b ? `${a}-${b}` : `${b}-${a}`
}

export class TransportLab {
    #links = new Map()
    #confirmed = new Set()
    #replicas = new Map()
    #lastSequence = new Map()
    #linkId = 0
    #sequence = 0
    #loss = 0
    #metrics = {
        sent: 0, received: 0, dropped: 0, stale: 0, skipped: 0, forwarded: 0, bytes: 0,
        reliable: 0, reliableMs: null, peakReliableMs: null, peakBufferedAmount: 0
    }
    #state
    #signal
    #log
    #ticker
    #probes
    #closed = false

    constructor({ size, signal, log }) {
        this.#signal = signal
        this.#log = log
        this.#state = {
            members: Array.from({ length: size }, (_, i) => i + 1),
            active: [host, 2, 3], via: null, revision: 0
        }
    }

    async start() {
        try {
            const pairs = []
            for (const a of this.#state.active) {
                for (const b of this.#state.members) {
                    if (b > a) pairs.push([a, b])
                }
            }
            await this.#connect(pairs)
            this.#publish(this.#state.active, null)
            await this.#waitForConfirmation()
            this.#ticker = setInterval(() => this.#sendSnapshots(), 1000 / 60)
            this.#probes = setInterval(() => {
                for (const link of this.#links.values()) link.sendEvent(link.a, { type: 'ping' })
            }, 1000)
        } catch (error) {
            this.close()
            throw error
        }
    }

    async #connect(pairs) {
        const added = []
        try {
            for (const [a, b] of pairs) {
                const link = new RtcLink(a, b, ++this.#linkId, this.#metrics,
                    (from, to, data) => this.#receive(from, to, data))
                this.#links.set(pair(a, b), link)
                added.push(link)
            }
            await Promise.all(added.map(link => link.connect(this.#signal)))
        } catch (error) {
            for (const link of added) this.#remove(link.a, link.b)
            throw error
        }
    }

    #remove(a, b) {
        this.#links.get(pair(a, b))?.close()
        this.#links.delete(pair(a, b))
    }

    #publish(active, via) {
        const { members, revision } = this.#state
        this.#state = { members, active, via, revision: revision + 1 }
        this.#confirmed = new Set([host])
        for (const peer of members) {
            if (peer !== host) this.#send({ type: 'state', from: host, to: peer, state: this.#state })
        }
    }

    async #waitForConfirmation() {
        const deadline = performance.now() + 5000
        while (this.#confirmed.size < this.#state.members.length) {
            if (this.#closed || performance.now() > deadline) {
                throw new Error('Не все участники подтвердили полное состояние комнаты')
            }
            await new Promise(resolve => setTimeout(resolve, 20))
        }
        this.#log(`Состояние №${this.#state.revision} сверено у всех участников`)
    }

    async swapReserve() {
        const { active, members, via } = this.#state
        const previous = active[2]
        const next = previous === 3 ? 4 : 3
        const preserved = this.#links.get(pair(host, next))
        const peers = members.filter(id => id !== next && !active.includes(id))
        await this.#connect(peers.map(id => [next, id]))
        try {
            if (members.some(id => id !== next && !this.#links.get(pair(next, id))?.open)) {
                throw new Error('Не удалось подготовить резерв')
            }
            this.#publish([host, active[1], next], via)
            await this.#waitForConfirmation()
        } catch (error) {
            for (const id of peers) this.#remove(next, id)
            if (!this.#closed) this.#publish(active, via)
            throw error
        }
        for (const id of peers) this.#remove(previous, id)
        this.#log(`Резерв ${previous} → ${next}. Соединение ${host}–${next} №${preserved.id} сохранено`)
    }

    async disconnect() {
        const { active } = this.#state
        const via = active.slice(1).find(peer => this.#links.get(pair(host, peer))?.open
            && this.#links.get(pair(peer, interruptedPeer))?.open)
        if (!via) throw new Error('Нет доступного пути через резерв')

        this.#remove(host, interruptedPeer)
        this.#publish(active, via)
        this.#log(`Связь ${host}–${interruptedPeer} оборвана. Маршрут ${host} ↔ ${via} ↔ ${interruptedPeer}`)
        await this.#waitForConfirmation()
    }

    async reconnect() {
        const { active, via } = this.#state
        if (!via) return

        await this.#connect([[host, interruptedPeer]])
        this.#publish(active, null)
        try {
            await this.#waitForConfirmation()
        } catch (error) {
            this.#remove(host, interruptedPeer)
            if (!this.#closed) this.#publish(active, via)
            throw error
        }
        this.#log(`Прямая связь ${host}–${interruptedPeer} восстановлена`)
    }

    #nextHop(from, to) {
        if (this.#state.via && pair(from, to) === pair(host, interruptedPeer)) return this.#state.via
        return to
    }

    #send(message) {
        const { from, to, packet } = message
        const link = this.#links.get(pair(from, this.#nextHop(from, to)))
        if (packet) {
            if (link?.sendSnapshot(from, packet)) this.#metrics.sent++
        } else {
            link?.sendEvent(from, message)
        }
    }

    #sendSnapshots() {
        const { members, active } = this.#state
        const time = performance.now()
        const sequence = ++this.#sequence
        for (const from of members) {
            const recipients = from === host ? members : active
            for (const to of recipients) {
                if (from !== to) this.#snapshot(from, to, time, sequence)
            }
        }
    }

    #snapshot(from, to, time = performance.now(), sequence = ++this.#sequence) {
        const packet = new ArrayBuffer(64)
        const view = new DataView(packet)
        view.setUint8(0, from)
        view.setUint8(1, to)
        view.setUint32(2, sequence)
        view.setFloat64(6, time)
        this.#send({ from, to, packet })
    }

    #receive(sender, receiver, data) {
        if (this.#closed) return
        const snapshot = data instanceof ArrayBuffer ? new DataView(data) : null
        const from = snapshot ? snapshot.getUint8(0) : data.from
        const to = snapshot ? snapshot.getUint8(1) : data.to
        const hop = this.#nextHop(from, to)
        const direct = sender === from && receiver === hop
        const relayed = hop !== to && sender === hop && receiver === to
        if (!direct && !relayed) return

        if (snapshot && Math.random() * 100 < this.#loss) {
            this.#metrics.dropped++
            return
        }
        if (receiver !== to) {
            const link = this.#links.get(pair(receiver, to))
            const sent = snapshot ? link?.sendSnapshot(receiver, data) : link?.sendEvent(receiver, data)
            if (sent) this.#metrics.forwarded++
            return
        }

        if (snapshot) {
            const sequence = snapshot.getUint32(2)
            const age = performance.now() - snapshot.getFloat64(6)
            const key = `${from}>${to}`
            if (age > snapshotAgeLimitMs || sequence <= (this.#lastSequence.get(key) ?? 0)) {
                this.#metrics.stale++
                return
            }
            this.#lastSequence.set(key, sequence)
            this.#metrics.received++
        } else if (data.type === 'state' && from === host) {
            const current = this.#replicas.get(to)
            if (current && current.revision > data.state.revision) return
            this.#replicas.set(to, data.state)
            this.#send({ type: 'ack', from: to, to: host, state: this.#replicas.get(to) })
        } else if (data.type === 'ack' && to === host && JSON.stringify(data.state) === JSON.stringify(this.#state)) {
            this.#confirmed.add(from)
        }
    }

    setLoss(percent) {
        this.#loss = Math.max(0, Math.min(100, percent))
    }

    burst() {
        this.#snapshot(host, 2, performance.now() - snapshotAgeLimitMs - 1)
        for (let i = 0; i < 1024; i++) this.#snapshot(host, 2)
        this.#links.get(pair(host, 2)).sendEvent(host, { type: 'ping' })
        this.#log('Проверка 1–2. Устаревший пакет, 1024 попытки отправки снимков и контрольное событие')
    }

    report() {
        const { members, active, via, revision } = this.#state
        const links = Array.from(this.#links.values(), link => link.report())
        const measured = links.filter(link => link.open && link.rttMs !== null)
        const rttMs = measured.length ? measured.reduce((sum, link) => sum + link.rttMs, 0) / measured.length : null
        return {
            size: members.length, active, via, revision, links, rttMs,
            disconnected: via !== null, synced: this.#confirmed.size, ...this.#metrics
        }
    }

    close() {
        this.#closed = true
        clearInterval(this.#ticker)
        clearInterval(this.#probes)
        for (const link of this.#links.values()) link.close()
        this.#links.clear()
    }
}
