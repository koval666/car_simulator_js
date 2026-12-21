const overload = { fault: 'congested', durationMs: 18000, rttMs: 200 }
const cases = {
    batch: [{}, { scenario: 'dense' }, { fault: 'loss' }, { fault: 'congested' }],
    recovery: [
        {}, { fault: 'handover', migrate: false }, { fault: 'handover' }, { fault: 'return' }, { fault: 'ackLoss' },
        { fault: 'loss', migrate: false, rttMs: 200, pauseMs: 274, agreement: true }
    ],
    profiles: [
        { fault: 'loss', rttMs: 88 }, { fault: 'loss', rttMs: 200 },
        { fault: 'loss', rttMs: 88, pauseMs: 274 }, { fault: 'loss', rttMs: 200, pauseMs: 274 },
        { scenario: 'dense', fault: 'loss', rttMs: 200, pauseMs: 274 }, overload
    ],
    congested: [overload],
    partial: [{ rttMs: 88 }]
}

export const reportCounts = Object.fromEntries(Object.entries(cases).map(([mode, rows]) => [mode, rows.length * 2]))

function check(condition, field) {
    if (!condition) throw new Error(`Неполные или неверные данные в поле ${field}`)
}

function numbers(row, keys, nullable = false) {
    for (const key of keys.split(' ')) {
        const value = row?.[key]
        check(nullable && value === null || Number.isFinite(value) && value >= 0, key)
    }
}

function counters(row, keys) {
    for (const key of keys.split(' ')) check(Number.isSafeInteger(row?.[key]) && row[key] >= 0, key)
}

function matches(mode, report, row, second) {
    const { scenario = 'approach', fault = 'clean', durationMs = 6000, migrate = true, rttMs, pauseMs = 0 } = row
    if (report?.count !== 16 || report.durationMs !== durationMs || report.scenario !== scenario
        || report.fault !== fault || (report.migrate ?? true) !== migrate) return false

    const batch = mode === 'batch'
    const partial = mode === 'partial'
    const agreement = row.agreement === true
    const display = agreement || mode === 'profiles' || mode === 'congested' && second
    if (report.mode !== (batch && !second ? 'uniform' : 'adaptive')
        || report.display !== display || report.selective !== (!batch && !agreement && second)) return false

    if (mode === 'recovery' && !agreement || partial) {
        if (report.target?.from !== 15 || report.target.to !== 10) return false
    } else if (report.target != null) return false

    if (batch) return report.profile == null && report.recovery == null
    const profile = report.profile
    if (!agreement && profile?.stableIntervals != null) return false
    if (mode === 'recovery') {
        const data = report.recovery
        if (data?.enabled !== second || data.migrate !== migrate || data.from !== 15 || data.to !== 10) return false
        if (agreement) {
            return profile?.rttMs === rttMs && profile.pauseMs === pauseMs && profile.partial === false
                && data.agreement != null
        }
        return profile == null && report.target.blackoutMs === 300 && data.agreement == null
    }
    return profile?.rttMs === rttMs && profile.pauseMs === pauseMs && profile.partial === partial
        && report.recovery === (mode === 'profiles' ? second : true)
}

function checkAge(sample) {
    counters(sample, 'samples missing fullRate')
    check(sample.missing + sample.fullRate <= sample.samples, 'samples')
    numbers(sample, 'p95Ms maxMs', sample.samples === sample.missing)
}

function checkContact(contact) {
    counters(contact, 'samples admitted unavailable staleVisible displayOnlyAtReceipt blockedVisible unsafe')
    numbers(contact, 'minAgeMs maxAgeMs', !contact.staleVisible)
    check(contact.admitted <= contact.samples && contact.unsafe <= contact.admitted
        && contact.blockedVisible <= contact.staleVisible && contact.displayOnlyAtReceipt <= contact.staleVisible
        && contact.unavailable + contact.staleVisible <= contact.samples, 'contact')
}

function checkProfile(report) {
    const { delivery, gaps, distant } = report
    for (const series of [gaps, distant]) {
        counters(series, 'directions exceeded intervals overdue unfinished')
        numbers(series, 'p95Ms p99Ms maxMs excessP95Ms excessMaxMs', !series.intervals)
        numbers(series, 'unfinishedMaxMs', !series.unfinished)
        check(series.exceeded <= series.directions && series.unfinished <= series.overdue
            && series.overdue <= series.intervals, 'intervals')
    }
    counters(report, 'unseen')
    counters(delivery, 'ackBytes ackPackets retries retryUseful retryExtra retryMissed ackLate pending')
    counters(delivery, 'displayOnly partialBatches cancelled falseCancellations')
    numbers(delivery, 'ackP95Ms ackMaxMs', !delivery.ackPackets)
    check(delivery.retries === delivery.retryUseful + delivery.retryExtra + delivery.retryMissed, 'retries')
    checkContact(report.contact)
    if (report.scenario !== 'dense') {
        checkAge(report.near)
        checkContact(report.nearContact)
        check(report.near.samples === report.nearContact.samples, 'nearContact.samples')
    }
    if (report.profile.partial) {
        const trace = report.partial
        counters(trace, 'targetTick acceptedMask rejectedMask ackBytes')
        check(trace.to === 10 && trace.received?.owner === 1 && trace.refused?.owner === 15, 'partial')
        for (const owner of [trace.received, trace.refused]) {
            check(typeof owner.accepted === 'boolean', 'accepted')
            numbers(owner, 'ageMs')
            numbers(owner, 'cancelTick ackTick retryTick retryDeliveryMs', true)
        }
    }
}

function checkAgreementPeriod(period, start, startTo, end, report) {
    const { pauseMs } = report.profile
    check(period?.pauseMs === start && period.pauseToMs === startTo
        && period.resumeFromMs === start + pauseMs && period.resumeToMs === startTo + pauseMs, 'agreement.pauseMs')
    const times = 'entryMs readyFromMs readyToMs releaseMs bilateralMs'
    numbers(period, times + ' contactMs delayMs', true)
    for (const key of times.split(' ')) {
        const time = period[key]
        check(time === null || time >= start && time < end, key)
    }
    check(typeof period.entryAdmitted === 'boolean' && (!period.entryAdmitted || period.entryMs !== null),
        'entryAdmitted')
    check(period.readyFromMs === null || period.readyFromMs >= period.resumeFromMs, 'readyFromMs')
    check(period.readyToMs === null || period.readyToMs >= period.resumeToMs, 'readyToMs')
    check(period.bilateralMs === null || period.bilateralMs >= period.resumeToMs, 'bilateralMs')
    check(period.contactMs === null || period.bilateralMs !== null && period.contactMs >= period.bilateralMs
        && period.contactMs < report.durationMs, 'contactMs')
    const delay = period.contactMs === null ? null : period.contactMs - period.resumeToMs
    check(period.delayMs === delay, 'delayMs')
}

function checkAgreement(report) {
    const intervals = report.profile.stableIntervals
    check(Array.isArray(intervals) && intervals.length === 2
        && intervals[0]?.startMs === 2500 && intervals[0].endMs === 3500
        && intervals[1]?.startMs === 4500 && intervals[1].endMs === report.durationMs, 'profile.stableIntervals')
    const { agreement, enabled, bytes, skipped, workP95Ms } = report.recovery
    check(bytes === report.roles.reduce((sum, role) => sum + role.sentBytes, 0)
        && skipped === report.skipped && workP95Ms === report.workP95Ms, 'recovery')
    counters(agreement, 'statusBytes sent received rejected attempts admitted bilateral unilateral')
    counters(agreement, 'unsafe unsafeUnilateral staleBlocked overlapBlocked')
    const { statusBytes, sent, received, rejected, attempts, admitted, bilateral, unilateral, periods } = agreement
    check(statusBytes === sent * 8 && statusBytes <= bytes && received <= sent && rejected <= received
        && (enabled || sent === 0), 'agreement.sent')
    check(bilateral + unilateral <= attempts && admitted <= bilateral && agreement.unsafe <= admitted
        && agreement.unsafeUnilateral <= unilateral && agreement.staleBlocked <= attempts
        && agreement.overlapBlocked <= attempts, 'agreement.attempts')
    if (!enabled) check(bilateral === admitted && unilateral === 0, 'agreement.bilateral')
    check(Array.isArray(periods) && periods.length === 2, 'agreement.periods')
    checkAgreementPeriod(periods[0], 1500, 1500, 3500, report)
    checkAgreementPeriod(periods[1], 3500, 3600, report.durationMs, report)
}

function checkRun(mode, report) {
    counters(report, 'links ticks skipped')
    check(report.links === 42 && report.ticks > 0 && report.ticks + report.skipped === report.durationMs * 60 / 1000,
        'links / ticks / skipped')
    numbers(report, 'elapsedMs outMbps workP95Ms')
    numbers(report, 'rttMs', true)
    check(report.elapsedMs >= report.durationMs, 'elapsedMs')
    check(Array.isArray(report.roles) && report.roles.length === 3, 'roles')
    for (const [role, members] of [['host', 1], ['reserve', 2], ['client', 13]]) {
        const group = report.roles.find(item => item?.role === role)
        check(group?.members === members, role)
        counters(group, 'sentBytes receivedBytes sentPackets receivedPackets sentStates accepted dropped droppedStates rejected')
        numbers(group, 'outMbps inMbps payloadMbps hz queueBytes simulatedQueueBytes')
    }
    check(Array.isArray(report.nodes) && report.nodes.length === 3, 'nodes')
    for (const id of [0, 1, 2]) numbers(report.nodes.find(node => node?.id === id), 'minHz')
    checkAge(report.approach)
    if (report.scenario !== 'dense') {
        checkAge(report.headOn)
        checkAge(report.entry)
    }
    if (report.migrate !== false) {
        check(report.transfer?.expected === 13 && report.streams?.expected === 195, 'transfer / streams')
        for (const group of [report.transfer, report.streams]) {
            counters(group, 'recovered')
            check(group.recovered <= group.expected, 'recovered')
            numbers(group, 'gapMs lastMs', true)
        }
    }
    if (mode === 'recovery') {
        const data = report.recovery
        counters(data, 'bytes')
        if (data.agreement) {
            checkAgreement(report)
            return
        }
        counters(data, 'ackBytes lostAcks retries')
        numbers(data, 'beforeMs afterMs gapMs intervalMs excessMs lostTick retryTick', true)
        if (report.fault === 'return') {
            counters(data.safety, 'attempts staleBlocked overlapBlocked unsafe')
            numbers(data.safety, 'firstNearMs contactMs releaseMs', true)
        }
    }
    if (report.profile) checkProfile(report)
}

export function orderedReports(mode, reports) {
    check(Object.hasOwn(cases, mode), 'mode')
    check(Array.isArray(reports) && reports.length === reportCounts[mode], `${mode}.length`)
    const ordered = []
    for (const row of cases[mode]) {
        for (const second of [false, true]) {
            const matchesRow = reports.filter(report => matches(mode, report, row, second))
            const label = `${mode}, прогон ${ordered.length + 1}`
            if (matchesRow.length !== 1) throw new Error(`${label} — ожидался один результат, найдено ${matchesRow.length}`)
            try {
                checkRun(mode, matchesRow[0])
            } catch (error) {
                throw new Error(`${label} — ${error.message}`, { cause: error })
            }
            ordered.push(matchesRow[0])
        }
    }
    return ordered
}

export function validateReports(mode, reports) {
    if (mode !== 'all') {
        orderedReports(mode, reports)
        return
    }

    check(reports && Object.keys(reports).length === Object.keys(cases).length, 'runs')
    for (const key of Object.keys(cases)) orderedReports(key, reports[key])
}
