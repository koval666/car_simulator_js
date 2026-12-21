import { carLength, DistributionAgreement } from './distributionAgreement.js'
import { measureLoad, sampleApproach } from './load.js'

const count = 16
const from = 15
const to = 10
const title = 'Согласование после двух пауз'
const durationMs = 6000
const secondPauseMs = 3500
const extraPauseMs = 100
const profile = {
    title, rttMs: 200, pauseMs: 274, partial: false,
    stableIntervals: [{ startMs: 2500, endMs: secondPauseMs }, { startMs: 4500, endMs: durationMs }]
}

function sampleCrossing(car, id, seconds) {
    if (id !== from && id !== to) {
        sampleApproach(car, id, seconds)
        return
    }

    const direction = id === from ? 1 : -1
    const first = seconds < 3
    const distance = 50 * (first ? seconds - 2 : 4 - seconds)
    car.x = direction * Math.max(-17.5, Math.min(17.5, distance))
    car.vx = Math.abs(distance) < 17.5 ? direction * (first ? 50 : -50) : 0
    car.z = 1500
    car.vz = 0
}

function period(pauseMs, extraMs) {
    const resumeFromMs = pauseMs + profile.pauseMs
    return {
        pauseMs, pauseToMs: pauseMs + extraMs, resumeFromMs, resumeToMs: resumeFromMs + extraMs,
        entryMs: null, entryAdmitted: false, readyFromMs: null, readyToMs: null,
        releaseMs: null, bilateralMs: null, contactMs: null, delayMs: null
    }
}

function createAgreementProbe(agreement, periods) {
    const totals = {
        attempts: 0, admitted: 0, unsafe: 0, staleBlocked: 0, overlapBlocked: 0,
        unilateral: 0, unsafeUnilateral: 0, bilateral: 0
    }
    const unsafe = new Uint8Array(durationMs * 60 / 1000)
    const entry = new Uint8Array(unsafe.length)
    let overlapping = false

    function tick(nowMs, step, host, cars) {
        if (nowMs < periods[0].pauseMs) return

        const current = nowMs < periods[1].pauseMs ? periods[0] : periods[1]
        const distance = Math.abs(cars[from].x - cars[to].x)
        const { first, second } = agreement
        const tick = Math.floor(nowMs * 60 / 1000)
        const bilateral = first.admitted && second.admitted
        if (distance <= 30 && current.entryMs === null) {
            current.entryMs = nowMs
            entry[tick] = 1
        }
        const overlap = distance <= carLength
        if (overlapping && !overlap) current.releaseMs ??= nowMs
        overlapping = overlap

        if (nowMs >= current.resumeFromMs && first.window.ready) current.readyFromMs ??= nowMs
        if (nowMs >= current.resumeToMs && second.window.ready) current.readyToMs ??= nowMs
        const stale = !agreement.hostFresh || !first.window.fresh || !second.window.fresh
        unsafe[tick] = Number(stale || overlap)
        totals.attempts++
        if (first.admitted !== second.admitted) {
            totals.unilateral++
            if (unsafe[tick]) totals.unsafeUnilateral++
        }
        if (bilateral) {
            totals.bilateral++
            if (nowMs >= current.resumeToMs) current.bilateralMs ??= nowMs
        } else {
            if (stale) totals.staleBlocked++
            if (overlap) totals.overlapBlocked++
        }

        const admittedTick = agreement.admittedTick
        const sampleMs = admittedTick * 1000 / 60
        if (sampleMs < periods[0].pauseMs) return

        const original = sampleMs < periods[1].pauseMs ? periods[0] : periods[1]
        totals.admitted++
        if (unsafe[admittedTick]) totals.unsafe++
        if (entry[admittedTick]) original.entryAdmitted = true
        if (sampleMs >= original.resumeToMs && original.contactMs === null) {
            original.contactMs = nowMs
            original.delayMs = nowMs - original.resumeToMs
        }
    }

    function report() {
        return { ...totals, ...agreement.traffic, periods }
    }

    return { tick, report }
}

export async function measureAgreement(enabled, signal, onProgress) {
    const periods = [period(durationMs / 4, 0), period(secondPauseMs, extraPauseMs)]
    const second = periods[1]
    function paused(receiver, nowMs) {
        return receiver === from && nowMs >= second.pauseMs && nowMs < second.resumeFromMs
            || receiver === to && nowMs >= second.pauseToMs && nowMs < second.resumeToMs
    }

    const settings = {
        count, scenario: 'approach', mode: 'adaptive', durationMs, fault: 'loss', migrate: false,
        profile, display: true, selective: false, recovery: false, target: null
    }
    const agreement = new DistributionAgreement({ from, to, host: 0, count, enabled })
    const probe = createAgreementProbe(agreement, periods)
    const label = `${title} · ${enabled ? 'По сети' : 'В общей памяти'}`
    const report = await measureLoad(settings, sampleCrossing, signal,
        fraction => onProgress(label, fraction), probe, { agreement, paused })
    const bytes = report.roles.reduce((sum, role) => sum + role.sentBytes, 0)
    const recovery = {
        title, enabled, migrate: false, from, to, bytes,
        workP95Ms: report.workP95Ms, skipped: report.skipped, agreement: probe.report()
    }
    return { ...report, recovery }
}
