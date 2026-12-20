function createChannel(id, seed) {
    let state = seed
    for (const letter of id) state = Math.imul(state ^ letter.charCodeAt(0), 16777619)

    return {
        pending: [],
        random() {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0
            return state / 2 ** 32
        }
    }
}

export class Wire {
    #channels = new Map()
    #queue = new Array()
    #delayMs
    #loss
    #seed
    #oneWay
    #connected = true
    #inFlight = 0

    nowMs = 0
    stats = { sent: 0, lost: 0, retries: 0, delivered: 0, cancelled: 0 }

    constructor({ rttMs, lossPct, seed = 1, oneWay = false, relayMs = 0 }) {
        if (!(lossPct >= 0 && lossPct < 100)) throw new RangeError('Допустимы потери от 0% до менее чем 100%')
        if (!(rttMs >= 0 && relayMs >= 0)) throw new RangeError('Задержка не может быть отрицательной')

        this.#delayMs = rttMs / 2 + relayMs
        this.#loss = lossPct / 100
        this.#seed = seed
        this.#oneWay = oneWay
    }

    send(from, to, payload, reliable = false) {
        this.stats.sent++
        if (!this.#connected) {
            this.stats.cancelled++
            return
        }

        const id = `${from}:${to}:${reliable}`
        if (!this.#channels.has(id)) this.#channels.set(id, createChannel(id, this.#seed))
        const channel = this.#channels.get(id)
        const packet = { from, to, payload: structuredClone(payload), sentMs: this.nowMs }
        if (reliable) channel.pending.push(packet)
        this.#inFlight++
        this.#transmit(channel, packet, reliable)
    }

    #transmit(channel, packet, reliable) {
        if ((!this.#oneWay || packet.from === 'A') && channel.random() < this.#loss) {
            this.stats.lost++
            if (reliable) {
                this.#schedule(2 * this.#delayMs, () => {
                    this.stats.retries++
                    this.#transmit(channel, packet, reliable)
                })
            } else {
                this.#inFlight--
            }
            return
        }

        this.#schedule(this.#delayMs, receive => {
            if (!reliable) {
                this.#deliver(packet, receive)
                return
            }

            packet.ready = true
            while (channel.pending[0]?.ready) this.#deliver(channel.pending.shift(), receive)
        })
    }

    #deliver(packet, receive) {
        this.#inFlight--
        this.stats.delivered++
        const { from, to, payload, sentMs } = packet
        receive({ from, to, payload, sentMs, atMs: this.nowMs })
    }

    #schedule(delayMs, run) {
        const atMs = this.nowMs + delayMs
        let index = this.#queue.length
        while (index > 0 && this.#queue[index - 1].atMs > atMs) index--
        this.#queue.splice(index, 0, { atMs, run })
    }

    advanceTo(nowMs, receive) {
        if (nowMs < this.nowMs) throw new RangeError('Время модели не может идти назад')
        while (this.#queue[0]?.atMs <= nowMs) {
            const event = this.#queue.shift()
            this.nowMs = event.atMs
            event.run(receive)
        }
        this.nowMs = nowMs
    }

    disconnect() {
        this.#connected = false
        this.stats.cancelled += this.#inFlight
        this.#inFlight = 0
        this.#queue.length = 0
        for (const channel of this.#channels.values()) channel.pending.length = 0
    }

    reconnect() {
        this.#connected = true
    }
}
