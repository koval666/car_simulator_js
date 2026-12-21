function measured(route) {
    return route && route.stable !== false
        && route.received > 0 && route.sent >= route.received
        && Number.isFinite(route.rttMs) && route.rttMs >= 0
        && Number.isFinite(route.jitterMs) && route.jitterMs >= 0
}

function summarize(id, routes) {
    const delays = routes.map(route => route.rttMs)
    const uploads = routes.map(route => route.uploadKbps)
    const processing = routes.map(route => route.processingMs)
    return {
        id,
        loss: 1 - routes.reduce((sum, route) => sum + route.received, 0)
            / routes.reduce((sum, route) => sum + route.sent, 0),
        maxRttMs: Math.max(...delays),
        jitterMs: Math.max(...routes.map(route => route.jitterMs)),
        meanRttMs: delays.reduce((sum, delay) => sum + delay, 0) / routes.length,
        uploadKbps: uploads.every(Number.isFinite) ? Math.min(...uploads) : null,
        processingMs: processing.every(Number.isFinite) ? Math.max(...processing) : null
    }
}

export function rankCandidates(ids, routes) {
    const candidates = ids.flatMap(id => {
        const paths = ids.filter(peer => peer !== id)
            .map(peer => routes.find(route => route.from === id && route.to === peer))
        return paths.length && paths.every(measured) ? [summarize(id, paths)] : []
    })

    const compareUpload = candidates.every(candidate => candidate.uploadKbps !== null)
    const compareProcessing = candidates.every(candidate => candidate.processingMs !== null)
    return candidates.sort((a, b) => a.loss - b.loss
        || a.maxRttMs - b.maxRttMs
        || a.jitterMs - b.jitterMs
        || a.meanRttMs - b.meanRttMs
        || (compareUpload && b.uploadKbps - a.uploadKbps)
        || (compareProcessing && a.processingMs - b.processingMs)
        || a.id.localeCompare(b.id))
}

function hasMajority(group, votes) {
    return group.filter(id => votes.has(id)).length > group.length / 2
}

function isConfirmed(previous, next, votes) {
    return hasMajority(previous, votes)
        && hasMajority(next, votes)
        && votes.has(next[0])
        && next.every(id => previous.includes(id) || votes.has(id))
}

function copyRecord(record) {
    return JSON.parse(JSON.stringify(record))
}

export class Election {
    id
    current
    pending

    #ids
    #send
    #canServe
    #history = new Array()
    #votes = new Set()

    constructor(id, initial, send, ids, canServe) {
        this.id = id
        this.current = copyRecord(initial)
        this.pending = null
        this.#ids = new Set(ids)
        this.#send = send
        this.#canServe = canServe
    }

    accepts(from, generation) {
        return from === this.current.group[0] && generation === this.current.generation
    }

    propose(group, state) {
        const proposal = copyRecord({ generation: this.current.generation + 1, group, state })
        if (group[0] !== this.id || !this.#tryVote(proposal)) return false

        this.#votes.add(this.id)
        const voters = new Set([...this.current.group, ...group])
        for (const id of voters) {
            if (id !== this.id) this.#send(id, { type: 'proposal', proposal })
        }
        this.#tryCommit()
        return true
    }

    recover(peer) {
        this.#send(peer, { type: 'recover', generation: this.current.generation })
    }

    receive(from, packet) {
        if (from === this.id || !this.#ids.has(from)) return false

        switch (packet.type) {
            case 'proposal':
                if (from !== packet.proposal.group[0]) return false
                if (packet.proposal.generation > this.current.generation + 1) {
                    this.recover(from)
                    return false
                }
                if (!this.#tryVote(packet.proposal)) return false
                this.#send(from, { type: 'vote', proposal: this.pending })
                return true

            case 'vote':
                if (!this.pending || this.pending.group[0] !== this.id) return false
                if (!this.#isVoter(from, this.pending.group)) return false
                if (!this.#matchesPending(packet.proposal)) return false
                this.#votes.add(from)
                this.#tryCommit()
                return true

            case 'commit':
                if (from !== packet.record.proposal.group[0]) return false
                if (packet.record.proposal.generation > this.current.generation + 1) {
                    this.recover(from)
                    return false
                }
                return this.#acceptRecord(packet.record)

            case 'recover':
                this.#replyToRecovery(from, packet.generation)
                return true

            case 'history':
                for (const record of packet.records) {
                    if (record.proposal.generation <= this.current.generation) continue
                    if (!this.#acceptRecord(record)) return false
                }
                return true

            default:
                return false
        }
    }

    #isVoter(id, group) {
        return this.current.group.includes(id) || group.includes(id)
    }

    #isNext({ generation, group }) {
        return generation === this.current.generation + 1
            && this.current.group.includes(group[0])
            && group.length <= 3
            && new Set(group).size === group.length
            && group.every(id => this.#ids.has(id))
    }

    #matchesPending(proposal) {
        return JSON.stringify(this.pending) === JSON.stringify(proposal)
    }

    #tryVote(proposal) {
        if (!this.#isNext(proposal) || !this.#isVoter(this.id, proposal.group)) return false
        if (this.pending) return this.#matchesPending(proposal)
        if (proposal.group.includes(this.id) && this.#canServe && !this.#canServe(proposal)) return false

        this.pending = proposal
        return true
    }

    #tryCommit() {
        if (!this.pending || !isConfirmed(this.current.group, this.pending.group, this.#votes)) return

        const record = { proposal: this.pending, voters: [...this.#votes] }
        this.#store(record)
        for (const id of this.#ids) {
            if (id !== this.id) this.#send(id, { type: 'commit', record })
        }
    }

    #acceptRecord(record) {
        const { proposal, voters } = record
        if (!this.#isNext(proposal)) return false
        if (!isConfirmed(this.current.group, proposal.group, new Set(voters))) return false

        this.#store(record)
        return true
    }

    #store(record) {
        this.#history.push(record)
        this.current = record.proposal
        this.pending = null
        this.#votes.clear()
    }

    #replyToRecovery(peer, generation) {
        const records = this.#history.filter(record => record.proposal.generation > generation)
        if (records.length) this.#send(peer, { type: 'history', records })

        const proposal = this.pending
        if (!proposal || !this.#isVoter(peer, proposal.group)) return
        if (proposal.group[0] === this.id) this.#send(peer, { type: 'proposal', proposal })
        if (proposal.group[0] === peer) this.#send(peer, { type: 'vote', proposal })
    }
}
