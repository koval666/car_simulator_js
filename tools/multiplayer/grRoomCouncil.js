import { readMandate, readSuccessionVote, reserveMandate, signSuccession, stateDigest } from './directory.js'
import { validBots } from './grRoomBots.js'
import { validPits } from './grRoomPits.js'

const leaseMs = 800
const electionMs = 1200
const keyPattern = /^[0-9a-f]{64}$/

function majority(group, votes) {
    return group.filter(peer => votes.has(peer)).length > group.length / 2
}

export function createCouncil(room, identity, slot, channels, readiness, elect) {
    let current, ballot, locked, election
    let heardAt = -Infinity
    let expires = -Infinity
    let granted = false
    const requests = new Map()

    function send(peer, message) {
        channels.get(peer)?.sendRoom(message)
    }

    function hasQuorum() {
        if (!current || election) return false
        if (slot !== room.host) return granted && performance.now() - heardAt < electionMs && channels.has(room.host)
        return room.coordinators.length === 1 || performance.now() < expires
    }

    room.canServe = () => hasQuorum() && !locked && !ballot

    function valid(record, host, epoch) {
        if (!record || record.vehicleId !== room.drive.vehicleId
            || !Number.isSafeInteger(record.revision) || record.revision < 0) return false
        const { occupants, keys, coordinators, mandate } = record
        if (!Array.isArray(occupants) || occupants.length !== room.limit
            || !Array.isArray(keys) || keys.length !== room.limit
            || !occupants.every((value, i) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff
                && (value ? keyPattern.test(keys[i]) : keys[i] === null))) return false
        const size = occupants.filter(Boolean).length
        if (!validBots(record, room.drive.botRoster)) return false
        if (!size || new Set(keys.filter(Boolean)).size !== size || !validPits(current, record, room.pitCount)
            || !Array.isArray(coordinators) || coordinators[0] !== host
            || !coordinators.every(peer => Number.isInteger(peer) && occupants[peer])
            || new Set(coordinators).size !== coordinators.length
            || (size <= 2 ? coordinators.length !== 1
                : coordinators.length < 2 || coordinators.length > 3)) return false
        if (coordinators.length < 3) return !mandate
        const reserves = readMandate(mandate, keys[host], room.id, epoch + 1, record.revision)
        return reserves?.[0] === keys[coordinators[1]] && reserves[1] === keys[coordinators[2]]
    }

    function adopt(record, transferred = false) {
        if (current && record.revision <= current.revision) return
        const wasHost = current?.coordinators[0] === slot
        const started = ballot?.started
        current = record
        room.coordinators = record.coordinators
        room.revision = record.revision
        ballot = locked = election = undefined
        requests.clear()
        heardAt = performance.now()
        granted = true
        expires = transferred ? heardAt + leaseMs : wasHost && started !== undefined ? started + leaseMs : -Infinity
    }

    function pulse() {
        const now = performance.now()
        const active = hasQuorum()
        for (const sent of requests.keys()) {
            if (now - sent >= leaseMs) requests.delete(sent)
        }
        if (room.coordinators.length > 1) requests.set(now, new Set([slot]))
        const message = { type: 'pulse', epoch: room.chain.length, revision: room.revision, sent: now, active }
        for (const [peer, channel] of channels) {
            if (current.occupants[peer]) channel.sendRoom(message)
        }
    }

    function checkVotes() {
        const { votes, record, resolve } = ballot
        const next = record.coordinators
        if (majority(room.coordinators, votes) && majority(next, votes)
            && votes.has(next[0]) && next.every(peer => room.coordinators.includes(peer) || votes.has(peer))) {
            resolve(record)
        }
    }

    function requestVotes() {
        const { record, votes, digest, version } = ballot
        const voters = version === undefined ? new Set([...room.coordinators, ...record.coordinators])
            : [record.coordinators[0]]
        for (const peer of voters) {
            if (!votes.has(peer)) send(peer, { type: 'prepare', epoch: room.chain.length, record, digest, version })
        }
    }

    function agree(record, version) {
        const { revision, keys, coordinators } = record
        if (coordinators.length === 3) {
            const backups = coordinators.slice(1).map(peer => keys[peer])
            record.mandate = reserveMandate(identity, room.id, room.chain.length + 1, backups, revision)
        }
        return new Promise(resolve => {
            ballot = { record, version, digest: stateDigest(record), started: performance.now(), votes: new Set([slot]), resolve }
            requestVotes()
            checkVotes()
        })
    }

    function cancelTransfer() {
        if (ballot?.version === undefined) return
        const { record, digest, resolve } = ballot
        ballot = undefined
        send(record.coordinators[0], { type: 'cancelTransfer', epoch: room.chain.length, digest })
        resolve()
    }

    function prepare(peer, { record, digest, version }) {
        if (peer !== room.host || election || !current || record?.revision !== room.revision + 1
            || locked && locked.digest !== digest || stateDigest(record) !== digest) return
        const next = record.coordinators
        if (!Array.isArray(next) || !room.coordinators.includes(slot) && !next.includes(slot)
            || next[0] !== room.host && next.length > 2
            || !valid(record, next[0], room.chain.length)
            || record.occupants[slot] && record.keys[slot] !== identity.publicKey) return
        if (next[0] !== room.host && record.occupants[room.host]) {
            const local = readiness(true)
            if (slot !== next[0] || !local.ready || version !== local.version || !hasQuorum()) return
        }
        locked = {
            digest,
            departingHost: !record.occupants[room.host] && room.coordinators.includes(next[0]),
        }
        send(peer, { type: 'approved', epoch: room.chain.length, digest })
    }

    function unserved() {
        return current?.mandate && (!locked || locked.departingHost) && performance.now() - heardAt >= electionMs
    }

    function campaign() {
        const [, first, second] = room.coordinators
        if (slot !== first && slot !== second || !unserved()) return
        const message = { epoch: room.chain.length, revision: room.revision }
        if (election) {
            send(slot === first ? second : first, { type: 'elect', ...message, ...election })
        } else if (slot === second) {
            send(first, { type: 'available', ...message, ...readiness() })
        }
    }

    function nominate(peer, message) {
        const [, first, second] = room.coordinators
        if (peer !== second || slot !== first || election || !unserved()
            || !Number.isSafeInteger(message.version) || message.version < 0) return
        const local = readiness()
        const version = Math.max(local.version, message.version)
        const successor = local.ready && local.version === version ? first : second
        if (successor === second && (!message.ready || message.version !== version)) return
        const state = { revision: room.revision, successor, version, decision: Math.max(local.decision, message.decision) }
        const next = current.keys[successor]
        const vote = signSuccession(identity, current.mandate, next, stateDigest(state))
        election = { state, vote }
        campaign()
    }

    function confirm(peer, { state, vote }) {
        const [, first, second] = room.coordinators
        if (!unserved() || !state || state.revision !== room.revision
            || !Number.isSafeInteger(state.decision) || state.decision < 0
            || !Number.isSafeInteger(state.version) || state.version < 0
            || ![first, second].includes(state.successor)
            || !(slot === second && peer === first || slot === first && peer === second && election)) return
        const digest = stateDigest(state)
        if (election && digest !== stateDigest(election.state)) return
        const next = current.keys[state.successor]
        const mandate = current.mandate
        if (readSuccessionVote(vote, mandate, next, digest) !== current.keys[peer]) return
        const local = readiness()
        if (local.version > state.version || state.successor === slot && (!local.ready || local.version !== state.version)) return
        if (!election) election = { state, vote: signSuccession(identity, mandate, next, digest) }
        if (slot !== state.successor) campaign()
        else elect(state, { mandate, next, votes: [vote, election.vote], digest })
    }

    function receive(peer, message) {
        if (message.epoch !== room.chain.length || !current) return
        if (message.type === 'prepare') return prepare(peer, message)
        if (message.type === 'cancelTransfer' && peer === room.host && locked?.digest === message.digest) {
            locked = undefined
            return
        }
        if (message.type === 'approved' && ballot && message.digest === ballot.digest) {
            ballot.votes.add(peer)
            checkVotes()
            return
        }
        if (message.revision !== room.revision) return
        if (message.type === 'pulse' && peer === room.host && !election) {
            heardAt = performance.now()
            granted = message.active === true
            if (room.coordinators.includes(slot) && !locked) send(peer, { ...message, type: 'echo' })
        } else if (message.type === 'echo' && slot === room.host && room.coordinators.includes(peer)) {
            const votes = requests.get(message.sent)
            if (!votes) return
            votes.add(peer)
            if (majority(room.coordinators, votes)) expires = Math.max(expires, message.sent + leaseMs)
        } else if (message.type === 'available') nominate(peer, message)
        else if (message.type === 'elect') confirm(peer, message)
    }

    function tick() {
        if (!current) return
        if (slot === room.host) {
            pulse()
            if (ballot) requestVotes()
        } else campaign()
    }

    return {
        agree, cancelTransfer, adopt, valid, hasQuorum, receive, tick,
        get current() { return current },
        get votedForSuccessor() { return !!election },
    }
}
