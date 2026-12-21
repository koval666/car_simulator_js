import { RtcLink } from './rtcLink.js'

function key(a, b) {
    return a < b ? a + b : b + a
}

function summary({ from, to, sent, samples }) {
    const received = samples.length
    const rttMs = received ? samples.reduce((a, b) => a + b) / received : null
    const jitterMs = received ? Math.max(...samples) - Math.min(...samples) : null
    return { from, to, sent, received, rttMs, jitterMs }
}

export class FleetLinks {
    #links = new Map()
    #routes = new Map()
    #metrics = { reliable: 0, bytes: 0, peakBufferedAmount: 0, skipped: 0 }
    #receive
    #series = 0

    constructor(receive) {
        this.#receive = receive
    }

    async connect(group, members) {
        const opening = new Array()
        for (const a of group) {
            for (const b of members) {
                const id = key(a, b)
                if (a === b || this.#links.has(id)) continue

                const link = new RtcLink(a, b, id, this.#metrics,
                    (from, to, data) => this.#deliver(from, to, data))
                this.#links.set(id, link)
                opening.push(link.connect((from, to, description) => description))
            }
        }
        await Promise.all(opening)
    }

    retain(group, members) {
        for (const [id, link] of this.#links) {
            const { a, b } = link
            if (members.includes(a) && members.includes(b) && (group.includes(a) || group.includes(b))) continue
            link.close()
            this.#links.delete(id)
        }
    }

    send(from, to, message) {
        return this.#links.get(key(from, to))?.sendEvent(from, message)
    }

    snapshot(from, to, packet) {
        return this.#links.get(key(from, to))?.sendSnapshot(from, packet)
    }

    beginProbes(ids) {
        this.#series++
        this.#routes.clear()
        for (const from of ids) {
            for (const to of ids) {
                if (from !== to) this.#routes.set(from + to, { from, to, sent: 0, samples: [] })
            }
        }
    }

    probe() {
        for (const route of this.#routes.values()) {
            route.sent++
            this.snapshot(route.from, route.to, new Float64Array([-1, this.#series, performance.now()]))
        }
    }

    endProbes() {
        const routes = Array.from(this.#routes.values(), summary)
        this.#routes.clear()
        return routes
    }

    #deliver(from, to, data) {
        if (!(data instanceof ArrayBuffer)) return this.#receive(from, to, data)

        const packet = new Float64Array(data)
        if (packet[0] > 0) return this.#receive(from, to, packet)
        if (packet[1] !== this.#series) return

        if (packet[0] === -1) {
            packet[0] = -2
            this.snapshot(to, from, packet)
        } else {
            this.#routes.get(to + from)?.samples.push(performance.now() - packet[2])
        }
    }

    report() {
        let connections = 0
        let channels = 0
        for (const link of this.#links.values()) {
            if (link.open) connections++
            channels += link.channels
        }
        return { connections, channels }
    }
}
