import { advance, gap, resolveContact, sampleApproach } from './contact.js'
import { Driver, encounterId } from './driver.js'
import { Wire } from './wire.js'

const stepMs = 5
const durationMs = 3000
const snapshotMs = 20
const migrationMs = 100

class ContactHistory {
    samples = new Map()
    checkedMs = -1
    previousGap = Infinity

    check(index, history) {
        for (const { timeMs, car } of history) {
            if (timeMs <= this.checkedMs) continue
            const pair = this.samples.get(timeMs) ?? [null, null]
            pair[index] = car
            this.samples.set(timeMs, pair)
            if (!pair[1 - index]) continue

            this.checkedMs = timeMs
            this.samples.delete(timeMs)
            const cars = resolveContact(pair[0], pair[1])
            const distance = gap(pair[0], pair[1])
            if (cars || distance > this.previousGap) return { timeMs, cars }
            this.previousGap = distance
        }
        return null
    }
}

function reconcile(a, b) {
    const agreed = a.decision ?? b.decision
    if (a.decision && b.decision) return agreed
    if (agreed && !agreed.cars) return agreed
    if (agreed && resolveContact(a.car, b.car)) return { ...agreed, reconciledMs: a.timeMs }
    return { skipped: true }
}

function advanceReference(hit, timeMs) {
    return hit.cars.map(car => advance(car, timeMs - hit.timeMs))
}

export function runExperiment({
    scenario = 'headOn', mode = 'predict', disconnect = 'none', recordFrames = true,
    rttMs = 100, lossPct = 0, seed = 1, oneWay = false, relayMs = 0, acceleration = false,
} = {}) {
    const frames = new Array()
    const events = new Array()
    const log = (timeMs, actor, text) => events.push({ timeMs, actor, text })
    const drivers = [0, 1].map(index => new Driver(index, scenario, mode, acceleration, log))
    const wire = new Wire({ rttMs, lossPct, seed, oneWay, relayMs })
    const history = new ContactHistory()
    const reports = new Set()
    const records = new Array(2)
    let referenceHit
    let hostDecisionMs
    let disconnectMs
    let phase = 'running'

    function loseHost() {
        disconnectMs = wire.nowMs
        phase = 'offline'
        wire.disconnect()
        log(wire.nowMs, 'host', 'Связь потеряна, новые контакты отключены')
    }

    function startMigrationIfDue(timeMs) {
        if (phase !== 'offline' || disconnectMs === undefined || timeMs < disconnectMs + migrationMs) return
        phase = 'reconciling'
        wire.reconnect()
        log(wire.nowMs, 'host', 'Новый хост запрашивает сверку события ' + encounterId)
        for (const driver of drivers) {
            wire.send(driver.id, 'host', {
                type: 'record', id: encounterId, timeMs: wire.nowMs, car: driver.ownCar(wire.nowMs),
                decision: driver.decision, predicted: !!driver.reaction,
            }, true)
        }
    }

    function publish(result) {
        for (const driver of drivers) {
            wire.send('host', driver.id, { type: 'decision', id: encounterId, ...result }, true)
        }
    }

    function receiveAtHost(from, payload) {
        const index = from === 'A' ? 0 : 1
        if (payload.type === 'snapshot') {
            const { timeMs, car } = payload
            wire.send('host', drivers[1 - index].id, { type: 'pose', timeMs, car })
            if (phase !== 'running' || hostDecisionMs !== undefined) return
            const result = history.check(index, payload.history)
            if (!result) return
            if (disconnect === 'before') {
                loseHost()
                return
            }

            hostDecisionMs = wire.nowMs
            const outcome = result.cars ? 'Контакт подтверждён' : 'Машины разошлись без удара'
            log(wire.nowMs, 'host', `${outcome} по истории обеих машин`)
            publish(result)
            return
        }

        if (payload.id !== encounterId) return
        if (payload.type === 'claim') {
            if (reports.has(from)) return
            reports.add(from)
            log(wire.nowMs, 'host', `Заявка ${from} отнесена к ${payload.id}`)
        } else if (payload.type === 'record' && phase === 'reconciling') {
            records[index] = payload
            const state = payload.decision ? 'решение принято' : payload.predicted ? 'только прогноз' : 'без отклика'
            log(wire.nowMs, 'host', `Журнал ${from} — ${state}`)
            if (!records[1 - index]) return

            const result = reconcile(records[0], records[1])
            phase = 'recovered'
            log(wire.nowMs, 'host', result.skipped
                ? 'Спорный контакт пропущен, позднего импульса не будет'
                : 'Новому хосту передано решение, повторная доставка по тому же ID')
            publish(result)
        }
    }

    function receive({ from, to, payload }) {
        if (to === 'host') {
            receiveAtHost(from, payload)
            return
        }

        const driver = drivers[to === 'A' ? 0 : 1]
        if (payload.type === 'pose') {
            driver.receivePose(payload)
            return
        }
        driver.receiveDecision(wire.nowMs, payload)
        if (phase !== 'running') return
        const bothReceived = drivers.every(owner => owner.decision)
        if (disconnect === 'between' || (disconnect === 'after' && bothReceived)) loseHost()
    }

    for (let timeMs = 0; timeMs <= durationMs; timeMs += stepMs) {
        wire.advanceTo(timeMs, receive)
        startMigrationIfDue(timeMs)

        const free = sampleApproach(scenario, timeMs)
        if (!referenceHit) {
            const cars = resolveContact(free[0], free[1])
            if (cars) {
                referenceHit = { timeMs, cars }
                log(timeMs, 'reference', 'Эталонный контакт')
            }
        }
        const reference = referenceHit ? advanceReference(referenceHit, timeMs) : free
        const frame = { timeMs, reference }
        for (const driver of drivers) {
            if (phase === 'running') {
                const claim = driver.detectContact(timeMs)
                if (claim) wire.send(driver.id, 'host', claim, true)
            }
            if (phase !== 'offline' && timeMs % snapshotMs === 0) {
                wire.send(driver.id, 'host', driver.snapshot(timeMs, free[driver.index]))
            }
            const view = driver.view(timeMs)
            driver.measure(timeMs, view, reference)
            frame[driver.id] = view
        }
        if (recordFrames) frames.push(frame)
    }
    return {
        frames, events, stats: wire.stats, drivers: drivers.map(driver => driver.summary(durationMs)),
        contactMs: referenceHit?.timeMs ?? null, hostDecisionMs: hostDecisionMs ?? null,
        disconnectMs: disconnectMs ?? null, durationMs, stepMs,
    }
}
