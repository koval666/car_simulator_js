import { measureAgreement } from './loadAgreement.js'
import { measureLoad, sampleApproach } from './load.js'
import { createReturnProbe } from './loadReturn.js'

const from = 15
const to = 10
const durationMs = 6000
const target = { from, to, blackoutMs: 300 }
const returnSeconds = (durationMs / 2 + target.blackoutMs) / 1000
const cases = [
    { title: 'Смена без потерь', migrate: true, fault: 'clean' },
    { title: 'Потеря без смены хоста', migrate: false, fault: 'handover' },
    { title: 'Потеря при смене хоста', migrate: true, fault: 'handover' },
    { title: 'Обрыв и новое появление рядом', migrate: true, fault: 'return' },
    { title: 'Потеря квитанций при смене хоста', migrate: true, fault: 'ackLoss' }
]

function sampleReturn(car, id, seconds) {
    if (id !== from || seconds < returnSeconds) {
        sampleApproach(car, id, seconds)
        return
    }

    sampleApproach(car, to, seconds)
    car.appearance = 2
    car.x += (seconds - returnSeconds) * 25 - 6.3
    car.vx += 25
}

function createRecoveryProbe({ title, fault, migrate }, enabled) {
    const middleMs = durationMs / 2
    const monitor = fault === 'return' ? createReturnProbe(from, to, middleMs) : null
    const recovery = {
        title, enabled, migrate, from, to,
        intervalMs: null, beforeMs: null, afterMs: null,
        lostTick: null, retryTick: null, retries: 0, ackBytes: 0, lostAcks: 0, safety: monitor?.safety
    }

    return {
        report({ workP95Ms, skipped, roles }) {
            const bytes = roles.reduce((total, role) => total + role.sentBytes, 0)
            const { beforeMs, afterMs, intervalMs } = recovery
            const gapMs = beforeMs !== null && afterMs !== null ? afterMs - beforeMs : null
            const excessMs = gapMs !== null && intervalMs !== null ? Math.max(0, gapMs - intervalMs) : null
            return { ...recovery, gapMs, excessMs, bytes, workP95Ms, skipped }
        },
        tick: monitor?.tick,
        accepted(receiver, owner, sourceMs, intervalMs, host, nowMs, state) {
            monitor?.accepted(receiver, owner, intervalMs, nowMs, state)
            if (receiver !== to || owner !== from || recovery.afterMs !== null) return
            if (nowMs < middleMs) {
                recovery.beforeMs = nowMs
                recovery.intervalMs = intervalMs
                return
            }

            recovery.afterMs = nowMs
        },
        loss(host, receiver, tick) {
            if (receiver === to) recovery.lostTick ??= tick
        },
        retry(host, receiver, owner, tick) {
            if (receiver !== to || owner !== from) return
            recovery.retryTick ??= tick
            recovery.retries++
        },
        ack(bytes) {
            recovery.ackBytes += bytes
        },
        ackLoss() {
            recovery.lostAcks++
        }
    }
}

export async function compareRecovery({ signal, onProgress }) {
    const reports = new Array()
    const total = (cases.length + 1) * 2
    function progress(label, fraction) {
        onProgress?.(label, (reports.length + fraction) / total)
    }

    for (const scenario of cases) {
        const { migrate, fault, title } = scenario
        const sampleCar = fault === 'return' ? sampleReturn : sampleApproach
        for (const enabled of [false, true]) {
            const settings = {
                count: 16, scenario: 'approach', mode: 'adaptive', durationMs, fault, migrate, target,
                recovery: enabled, display: false, selective: enabled
            }
            const label = `${title} · ${enabled ? 'Досрочная отправка' : 'Обычная отправка'}`
            const probe = createRecoveryProbe(scenario, enabled)
            const report = await measureLoad(settings, sampleCar, signal,
                fraction => progress(label, fraction), probe)
            reports.push({ ...report, recovery: probe.report(report) })
        }
    }
    for (const enabled of [false, true]) {
        reports.push(await measureAgreement(enabled, signal, progress))
    }
    return reports
}
