import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { botProfiles } from '../../src/profile'
import { botVehicle } from '../../src/multiplayer/botLine'
import { TrackDayTable } from '../../src/multiplayer/trackDay'
import { nowMs } from '../../src/simulation/clock'
import { supportsLapTiming } from '../../src/world/tracks/course'

const ticket = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const retryMs = 1000

function driverTicket(roomId, vehicleId, replace = false) {
    const key = 'yaGonka.trackDay.' + roomId + '.' + vehicleId
    const fresh = crypto.randomUUID()
    try {
        const stored = sessionStorage.getItem(key)
        if (!replace && ticket.test(stored)) return stored
        sessionStorage.setItem(key, fresh)
    } catch {
        return fresh
    }
    return fresh
}

function driverId(roomId, secret, vehicleId) {
    return bytesToHex(sha256(utf8ToBytes(roomId + ':' + secret + ':' + vehicleId)))
}

export function createTrackDay(room, slot, channels, profile, interrupt) {
    const { vehicleId } = room.drive
    const table = new TrackDayTable(vehicleId)
    const waiting = new Map()
    let confirmed = 0
    let proposed
    let repeatProposal
    const timed = supportsLapTiming(room.drive.configuration)
    let secret = driverTicket(room.id, vehicleId)
    let mine = driverId(room.id, secret, vehicleId)
    let generation = 0
    const pending = []
    let registered = 0
    let retry
    let startedAt = slot === room.host ? nowMs() : undefined
    let origin
    let elapsedMs = 0
    let disconnected = false
    let result = { status: 'ready', lap: 0, reason: '', lastTime: null }

    function send(peer, message) {
        channels.get(peer)?.sendRoom({ type: 'trackDay', epoch: room.chain.length, ...message })
    }

    function broadcast(row) {
        if (!row) return
        for (const peer of channels.keys()) send(peer, { kind: 'standing', version: confirmed, row })
    }

    function sync(peer, offset = 0) {
        if (slot !== room.host || !Number.isSafeInteger(offset) || offset < 0) return
        send(peer, { kind: 'page', version: confirmed, startedAt, ...table.page(offset) })
    }

    function followClock(peer, offset) {
        if (peer !== room.host || !Number.isFinite(origin)) return
        const target = origin - offset
        if (startedAt === undefined) startedAt = target
        else startedAt += Math.max(-2, Math.min(2, target - startedAt))
    }

    function acceptReceipt(reply) {
        const sent = pending[0]
        if (!sent || reply.generation !== sent.generation || reply.lap !== sent.lap || reply.time !== sent.time) return

        pending.shift()
        if (sent.generation === generation && result.lap === sent.lap) {
            result = { status: 'confirmed', lap: sent.lap, lastTime: sent.time, reason: '' }
        }
        sendNext()
    }

    function register(peer, data) {
        const driver = profile(peer)
        if (!driver || typeof data.secret !== 'string' || !ticket.test(data.secret)
            || !table.validVehicle(data.vehicleId)) return
        if (proposed?.row.slot === peer) {
            if (data.generation > proposed.row.generation) proposed.restart = true
            return
        }
        const id = driverId(room.id, data.secret, data.vehicleId)
        if (table.occupied(id, peer)) {
            send(peer, { kind: 'occupied', id })
            return
        }
        const row = table.register(peer, id, data.generation, driver, data.vehicleId)
        if (row && waiting.get(peer)?.generation < row.generation) waiting.delete(peer)
        broadcast(row)
    }

    function replyToDriver(peer, run, receipt) {
        const reply = { kind: 'receipt', generation: run, ...receipt }
        if (peer === slot) acceptReceipt(reply)
        else send(peer, reply)
    }

    function confirmFinish(row) {
        clearTimeout(repeatProposal)
        proposed = undefined
        confirmed++
        table.restore(row)
        broadcast(row)
        replyToDriver(row.slot, row.generation, row.last)
    }

    function requestSave() {
        if (!proposed) return
        repeatProposal = setTimeout(requestSave, retryMs)
        if (!room.canServe()) return
        for (const peer of room.coordinators) {
            if (peer !== slot) send(peer, proposed)
        }
    }

    function saveFinish(message) {
        const { revision, version, row } = message
        if (revision !== room.revision || version !== confirmed + 1 || !room.canServe()
            || !room.coordinators.includes(slot) || !table.validStanding(row) || row.slot === null
            || !row.last) return

        proposed = { version, revision, row }
        send(room.host, { kind: 'saved', version, revision })
    }

    function acceptSave(peer, { revision, version }) {
        if (!proposed || proposed.version !== version || proposed.revision !== revision
            || revision !== room.revision || !room.coordinators.includes(peer) || !room.canServe()) return

        const { row, departed, restart } = proposed
        confirmFinish(row)
        if (departed) broadcast(table.depart(row.slot))
        else if (restart) {
            if (row.slot === slot) resume()
            else send(row.slot, { kind: 'takeover' })
        }

        for (const [driver, lap] of waiting) {
            waiting.delete(driver)
            processResult(driver, lap)
            if (proposed) break
        }
    }

    function processResult(peer, message) {
        if (proposed?.row.slot === peer) return
        const response = table.evaluate(peer, message.generation, message)
        if (!response) return
        const { changed, receipt } = response
        if (!changed) return replyToDriver(peer, message.generation, receipt)
        if (!room.canServe()) return
        if (proposed) {
            waiting.set(peer, { generation: message.generation, ...receipt })
            return
        }
        if (room.coordinators.length === 1) return confirmFinish(changed)

        proposed = { kind: 'finish', version: confirmed + 1, revision: room.revision, row: changed }
        requestSave()
    }

    function resume() {
        registered = 0
        sendNext()
    }

    function sendNext() {
        clearTimeout(retry)
        if (!timed || !generation || disconnected) return
        const next = pending[0]
        const run = next?.generation ?? generation
        if (next) retry = setTimeout(sendNext, retryMs)
        if (run !== registered) {
            const registration = { kind: 'register', generation: run, secret, vehicleId }
            if (slot === room.host) register(slot, registration)
            else if (channels.has(room.host)) send(room.host, registration)
            else return
            registered = run
        }
        if (!next) return
        if (slot === room.host) processResult(slot, next)
        else send(room.host, { kind: 'result', ...next })
    }

    function confirmVersion(version) {
        if (!Number.isSafeInteger(version) || version <= confirmed) return
        confirmed = version
        proposed = undefined
    }

    function receive(peer, message, offset) {
        if (message.epoch !== room.chain.length || disconnected) return
        if (slot === room.host) {
            if (!timed) return
            if (message.kind === 'saved') acceptSave(peer, message)
            if (message.kind === 'register') register(peer, message)
            if (message.kind === 'result') processResult(peer, message)
            if (message.kind === 'more') sync(peer, message.offset)
            return
        }
        if (peer !== room.host) return
        if (message.kind === 'finish') return saveFinish(message)
        if (message.kind === 'page') {
            if (!Array.isArray(message.rows) || message.rows.length > 5 || !Number.isFinite(message.startedAt)
                || !message.rows.every(row => table.validStanding(row))) return

            origin = message.startedAt
            followClock(peer, offset)
            for (const row of message.rows) table.restore(row)
            if (Number.isSafeInteger(message.next) && message.next > 0) {
                send(peer, { kind: 'more', offset: message.next })
            } else {
                confirmVersion(message.version)
                channels.get(peer)?.sendRoom({ type: 'synced', epoch: room.chain.length })
            }
        } else if (message.kind === 'standing') {
            if (!table.validStanding(message.row)) return
            table.restore(message.row)
            confirmVersion(message.version)
        } else if (message.kind === 'receipt') {
            acceptReceipt(message)
        } else if (message.kind === 'occupied' && message.id === mine) {
            secret = driverTicket(room.id, vehicleId, true)
            mine = driverId(room.id, secret, vehicleId)
            resume()
        } else if (message.kind === 'takeover') {
            resume()
        }
    }

    function begin(run) {
        if (run === generation) return
        generation = run
        result = { status: 'ready', lap: 0, reason: '', lastTime: null }
        if (!pending.length) sendNext()
    }

    function record(run, event) {
        if (!timed || run !== generation || disconnected) return
        if ('invalid' in event) {
            result = { status: 'invalid', lap: event.lap, reason: event.invalid, lastTime: null }
            return
        }

        pending.push({ generation: run, lap: event.lap, time: event.time })
        result = { status: 'pending', lap: event.lap, reason: '', lastTime: null }
        if (pending.length === 1) sendNext()
    }

    function setBots(seats) {
        room.drive.botRoster.forEach((driver, index) => {
            const id = driverId(room.id, 'bot-' + driver, botVehicle.id)
            const peer = seats[index]
            if (peer === undefined) table.remove(id)
            else table.register(peer, id, 1, botProfiles[driver], botVehicle.id)
        })
    }

    function recordBot(peer, lap) {
        processResult(peer, { generation: 1, ...lap })
    }

    function depart(peer) {
        waiting.delete(peer)
        if (slot === room.host && proposed?.row.slot === peer) proposed.departed = true
        else if (slot === room.host) broadcast(table.depart(peer))
        else if (peer === room.host) {
            disconnected = true
            clearTimeout(retry)
            interrupt()
        }
    }

    function transfer(former) {
        origin = undefined
        if (disconnected) interrupt()
        disconnected = false
        waiting.clear()
        clearTimeout(repeatProposal)
        if (slot === room.host && proposed) {
            confirmed = proposed.version
            table.restore(proposed.row)
        }
        proposed = undefined
        if (former !== undefined) table.depart(former)
        if (slot === room.host) {
            for (const peer of channels.keys()) send(peer, { kind: 'takeover' })
        }
        resume()
    }

    function updateProfile(peer, driver) {
        if (slot !== room.host) return
        if (proposed?.row.slot === peer) {
            proposed.row.nickname = driver.nickname
            proposed.row.color = driver.color
        }
        broadcast(table.updateProfile(peer, driver))
    }

    function view() {
        if (startedAt !== undefined) elapsedMs = Math.max(elapsedMs, nowMs() - startedAt)
        const entries = table.standings(mine)
        if (disconnected) {
            return { elapsedMs, entries, status: 'disconnected', lap: 0, reason: 'Связь с хостом прервана', lastTime: null }
        }
        return { elapsedMs, entries, ...result }
    }

    function close() {
        clearTimeout(repeatProposal)
        clearTimeout(retry)
    }

    return {
        begin, record, recordBot, setBots, view, receive, sync, followClock, transfer, depart, resume, updateProfile, close,
        version: () => proposed?.version ?? confirmed,
        settled: () => !proposed,
    }
}
