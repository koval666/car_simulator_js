import { nodeCount } from './distribution.js'
import { measureLoad, sampleApproach, sampleDenseGroup } from './load.js'
import { histogramPercentile } from './loadMetrics.js'

const count = 16
const partial = {
    title: 'Частичный приём', rttMs: 88, fault: 'clean', target: { from: 15, to: 10 }
}
const congested = { title: 'Постоянная перегрузка', rttMs: 200, fault: 'congested', durationMs: 18000 }
const cases = [
    { title: 'Потери и перестановки', rttMs: 88 },
    { title: 'Потери и перестановки', rttMs: 200 },
    { title: 'Пауза при сближении', rttMs: 88, pauseMs: 274 },
    { title: 'Пауза при сближении', rttMs: 200, pauseMs: 274 },
    { title: 'Пауза в плотной группе', rttMs: 200, pauseMs: 274, scenario: 'dense' },
    congested
]

function createGapSeries() {
    const seen = new Uint8Array(count * count)
    const delayed = new Uint8Array(count * count)
    const gaps = new Array()
    const excesses = new Array()
    let intervals = 0
    let overdue = 0
    let unfinished = 0
    let unfinishedMaxMs = 0
    let maxMs = 0
    let excessMaxMs = 0

    function observe(index, gapMs, periodMs, ended) {
        const excessMs = Math.max(0, gapMs - periodMs)
        seen[index] = 1
        intervals++
        if (!ended) {
            unfinished++
            unfinishedMaxMs = Math.max(unfinishedMaxMs, gapMs)
        }
        if (excessMs > 0) {
            delayed[index] = 1
            overdue++
        }
        const gap = Math.round(gapMs)
        const excess = Math.round(excessMs)
        gaps[gap] = (gaps[gap] ?? 0) + 1
        excesses[excess] = (excesses[excess] ?? 0) + 1
        maxMs = Math.max(maxMs, gapMs)
        excessMaxMs = Math.max(excessMaxMs, excessMs)
    }

    function report() {
        return {
            intervals, overdue, unfinished,
            unfinishedMaxMs: unfinished ? unfinishedMaxMs : null,
            maxMs: intervals ? maxMs : null,
            excessMaxMs: intervals ? excessMaxMs : null,
            directions: seen.reduce((sum, value) => sum + value, 0),
            exceeded: delayed.reduce((sum, value) => sum + value, 0),
            p95Ms: histogramPercentile(gaps, intervals, 0.95),
            p99Ms: histogramPercentile(gaps, intervals, 0.99),
            excessP95Ms: histogramPercentile(excesses, intervals, 0.95)
        }
    }

    return { observe, report }
}

function createGapProbe() {
    const arrivals = new Float64Array(count * count).fill(-1)
    const periods = new Float64Array(count * count)
    const gaps = createGapSeries()
    const distant = createGapSeries()
    const empty = {
        age: 0, sequence: 0, duplicate: 0, appearance: 0, generation: 0,
        congested: 0, loss: 0, queue: 0, budget: 0, minAgeMs: Infinity, maxAgeMs: 0
    }
    const declinedByRoute = Array.from({ length: count * count }, () => ({ ...empty }))
    const lastDeclined = new Float64Array(count * count)
    let worst
    let unseen = (count - nodeCount) * (count - 1)

    function declined(to, owner, reason, nowMs, sourceMs) {
        const index = to * count + owner
        if (periods[index] !== 500) return

        const totals = declinedByRoute[index]
        totals[reason]++
        if (nowMs !== undefined) lastDeclined[index] = nowMs
        if (reason === 'age') {
            const age = nowMs - sourceMs
            totals.minAgeMs = Math.min(totals.minAgeMs, age)
            totals.maxAgeMs = Math.max(totals.maxAgeMs, age)
        }
    }

    function observe(index, endMs, closed) {
        const startMs = arrivals[index]
        const gapMs = endMs - startMs
        const periodMs = periods[index]
        gaps.observe(index, gapMs, periodMs, closed)
        if (periodMs !== 500) return

        distant.observe(index, gapMs, periodMs, closed)
        const totals = declinedByRoute[index]
        if (!worst || gapMs > worst.gapMs) {
            worst = {
                from: index % count, to: Math.floor(index / count),
                startMs, endMs, gapMs, closed, ...totals,
                minAgeMs: totals.age ? totals.minAgeMs : null,
                maxAgeMs: totals.age ? totals.maxAgeMs : null
            }
        }
        Object.assign(totals, empty)
    }

    function accepted(to, owner, sourceMs, intervalMs, host, nowMs) {
        if (to < nodeCount) return
        const index = to * count + owner
        if (arrivals[index] < 0) unseen--
        else observe(index, nowMs, true)
        arrivals[index] = nowMs
        periods[index] = intervalMs
    }

    function report(elapsedMs) {
        for (let index = 0; index < arrivals.length; index++) {
            if (arrivals[index] < 0) continue

            const endMs = Math.max(elapsedMs, lastDeclined[index])
            if (endMs - arrivals[index] > periods[index]) observe(index, endMs, false)
        }
        return { unseen, gaps: gaps.report(), distant: { ...distant.report(), worst: worst ?? null } }
    }

    return { accepted, declined, report }
}

export async function compareProfiles({ signal, onProgress, onPair, congestedOnly = false, partialOnly = false }) {
    const selected = partialOnly ? [partial] : congestedOnly ? [congested] : cases
    const profiles = selected.map(entry => ({
        scenario: 'approach', durationMs: 6000, fault: 'loss', pauseMs: 0, target: null, ...entry
    }))
    const reports = new Array()
    const totalMs = profiles.reduce((sum, entry) => sum + 2 * entry.durationMs, 0)
    let completedMs = 0
    for (const entry of profiles) {
        const { scenario, fault, durationMs, rttMs, pauseMs, title } = entry
        const profile = { title, rttMs, pauseMs, partial: partialOnly }
        const sampleCar = scenario === 'dense' ? sampleDenseGroup : sampleApproach
        const pair = new Array()
        for (const selective of [false, true]) {
            const recovery = partialOnly || congestedOnly || selective
            const display = !partialOnly && (!congestedOnly || selective)
            const settings = {
                count, scenario, fault, durationMs, mode: 'adaptive', recovery, profile, display, selective,
                target: entry.target
            }
            const probe = createGapProbe()
            const mode = selective ? 'С досылкой по машине' : recovery ? 'С досылкой по пачке' : 'Без досылки'
            const label = `${title} · ${rttMs} мс · ${mode}`
            const report = await measureLoad(settings, sampleCar, signal,
                fraction => onProgress?.(label, (completedMs + fraction * durationMs) / totalMs), probe)
            signal.throwIfAborted()
            completedMs += durationMs
            pair.push({ ...report, ...probe.report(report.elapsedMs) })
        }
        reports.push(...pair)
        onPair?.(pair)
    }
    return reports
}
