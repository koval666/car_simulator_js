import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { TrackDayTable } from '../../src/multiplayer/trackDay'
import { nowMs } from '../../src/simulation/clock'
import { supportsLapTiming } from '../../src/world/tracks/course'

const ticket = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const retryMs = 1000

function driverTicket(roomId, replace = false) {
    const key = 'yaGonka.trackDay.' + roomId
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

function driverId(roomId, secret) {
    return bytesToHex(sha256(utf8ToBytes(roomId + ':' + secret)))
}

export function createTrackDay(room, slot, channels, profile, interrupt) {
    const table = new TrackDayTable()
    const timed = supportsLapTiming(room.drive.configuration)
    let secret = driverTicket(room.id)
    let mine = driverId(room.id, secret)
    let generation = 0
    let current = []
    let pending
    let needsRegistration = false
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
        for (const peer of channels.keys()) send(peer, { kind: 'standing', row })
    }

    function sync(peer, offset = 0) {
        if (slot !== room.host || !Number.isSafeInteger(offset) || offset < 0) return
        send(peer, { kind: 'page', startedAt, ...table.page(offset) })
    }

    function followClock(peer, offset) {
        if (peer !== room.host || !Number.isFinite(origin)) return
        const target = origin - offset
        if (startedAt === undefined) startedAt = target
        else startedAt += Math.max(-2, Math.min(2, target - startedAt))
    }

    function forgetPending() {
        clearTimeout(retry)
        pending = undefined
    }

    function acceptReceipt(reply) {
        if (!pending || reply.generation !== generation || reply.lap !== pending[0]?.lap) return
        if (reply.time !== null && (!Number.isFinite(reply.time) || reply.time <= 0)) return
        if (typeof reply.reason !== 'string' || reply.reason.length > 80) return
        if (reply.time === null && !reply.reason) return
        forgetPending()
        result = {
            status: reply.reason ? 'invalid' : 'confirmed', lap: reply.lap,
            lastTime: reply.time, reason: reply.reason,
        }
    }

    function register(peer, data) {
        const driver = profile(peer)
        if (!driver || typeof data.secret !== 'string' || !ticket.test(data.secret)) return
        const id = driverId(room.id, data.secret)
        if (table.occupied(id, peer)) {
            send(peer, { kind: 'occupied', id })
            return
        }
        broadcast(table.register(peer, id, data.generation, driver))
    }

    function processEvent(peer, run, event) {
        const response = table.record(peer, run, event)
        if (!response) return
        broadcast(response.changed)
        if (!response.receipt) return
        const reply = { kind: 'receipt', generation: run, ...response.receipt }
        if (peer === slot) acceptReceipt(reply)
        else send(peer, reply)
    }

    function submit(event) {
        if (slot === room.host) processEvent(slot, generation, event)
        else send(room.host, { kind: 'crossing', generation, event })
    }

    function resume() {
        needsRegistration = true
        resendCrossings()
    }

    function resendCrossings() {
        if (!timed || !generation || disconnected) return
        if (needsRegistration) {
            if (slot === room.host) register(slot, { generation, secret })
            else if (channels.has(room.host)) send(room.host, { kind: 'register', generation, secret })
            else return
            needsRegistration = false
        }
        if (pending) pending.forEach(submit)
        current.forEach(submit)
    }

    function receive(peer, message, offset) {
        if (message.epoch !== room.chain.length || disconnected) return
        if (slot === room.host) {
            if (!timed) return
            if (message.kind === 'register') register(peer, message)
            if (message.kind === 'crossing') processEvent(peer, message.generation, message.event)
            if (message.kind === 'more') sync(peer, message.offset)
            return
        }
        if (peer !== room.host) return
        if (message.kind === 'page') {
            if (!Array.isArray(message.rows) || message.rows.length > 5 || !Number.isFinite(message.startedAt)) return
            origin = message.startedAt
            followClock(peer, offset)
            for (const row of message.rows) table.restore(row)
            if (Number.isSafeInteger(message.next) && message.next > 0) {
                send(peer, { kind: 'more', offset: message.next })
            } else {
                channels.get(peer)?.sendRoom({ type: 'synced', epoch: room.chain.length })
            }
        } else if (message.kind === 'standing') {
            table.restore(message.row)
        } else if (message.kind === 'receipt') {
            acceptReceipt(message)
        } else if (message.kind === 'occupied' && message.id === mine) {
            secret = driverTicket(room.id, true)
            mine = driverId(room.id, secret)
            resume()
        } else if (message.kind === 'takeover') {
            resume()
        }
    }

    function begin(run) {
        if (run === generation) return
        generation = run
        forgetPending()
        current = []
        result = { status: 'ready', lap: 0, reason: '', lastTime: null }
        resume()
    }

    function retryFinish() {
        if (!pending || disconnected) return
        submit(pending.at(-1))
        if (pending) retry = setTimeout(retryFinish, retryMs)
    }

    function record(run, event) {
        if (!timed || run !== generation) return
        if (disconnected) {
            if (event.gate === 0) interrupt()
            return
        }
        if (event.gate === 0) current = []
        current.push(event)
        if (event.invalid) {
            result = { status: 'invalid', lap: event.lap, reason: event.invalid, lastTime: null }
        } else if (event.gate === 3) {
            forgetPending()
            pending = current
            current = []
            result = { status: 'pending', lap: event.lap, reason: '', lastTime: null }
            retry = setTimeout(retryFinish, retryMs)
        }
        submit(event)
    }

    function depart(peer) {
        if (slot === room.host) broadcast(table.depart(peer))
        else if (peer === room.host) {
            disconnected = true
            forgetPending()
            interrupt()
        }
    }

    function transfer(former) {
        origin = undefined
        table.depart(former)
        if (slot === room.host) {
            for (const peer of channels.keys()) send(peer, { kind: 'takeover' })
        }
        resume()
    }

    function updateProfile(peer, driver) {
        if (slot === room.host) broadcast(table.updateProfile(peer, driver))
    }

    function view() {
        if (startedAt !== undefined) elapsedMs = Math.max(elapsedMs, nowMs() - startedAt)
        const entries = table.standings(mine)
        if (disconnected) {
            return { elapsedMs, entries, status: 'disconnected', lap: 0, reason: 'Связь с хостом прервана', lastTime: null }
        }
        return { elapsedMs, entries, ...result }
    }

    return { begin, record, view, receive, sync, followClock, transfer, depart, resendCrossings, updateProfile, close: forgetPending }
}
