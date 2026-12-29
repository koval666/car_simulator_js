import { readFile } from 'node:fs/promises';

const reasons = [
    'arguments', 'file', 'http', 'network', 'invalid', 'expired', 'browser', 'auth', 'token', 'write',
    'forbidden', 'region', 'usage', 'plan', 'reserve', 'quota', 'upstream', 'timeout',
];
const phases = ['offer', 'answer', 'open', 'barrier', 'echo', 'route'];

function relayEvent(base, mode, rows) {
    let pairs = 0;
    let passed = 0;
    let ice701 = 0;
    for (const row of rows) {
        if (!Number.isInteger(row.pairs) || row.pairs < 1 || row.pairs > 16
            || !Number.isInteger(row.passed) || row.passed < 0 || row.passed > row.pairs) throw new Error();
        pairs += row.pairs;
        passed += row.passed;
        const count = row.iceErrors?.[701];
        if (Number.isSafeInteger(count) && count > 0) ice701 += count;
    }

    const event = { ...base, stage: 'relay', mode, pairs, passed, ice701 };
    const median = rows[0].rttMs?.p50;
    if (rows.length === 1 && passed && Number.isFinite(median) && median >= 0 && median <= 5000) {
        event.ms = Math.round(median * 10) / 10;
    }
    if (passed < pairs) {
        event.result = passed ? 'partial' : 'failed';
        event.reason = phases.find(phase => rows.some(row => row.failures?.[phase] > 0)) ?? 'none';
    }
    return event;
}

function events(operation, report, version) {
    if (!['ok', 'partial', 'failed', 'error'].includes(report.status)) throw new Error();
    const reason = reasons.includes(report.error) ? report.error : 'none';
    const base = { source: 'github', version, result: report.status, reason, mode: 'none' };
    if (Number.isInteger(report.httpStatus) && report.httpStatus >= 100 && report.httpStatus <= 599) {
        base.httpStatus = report.httpStatus;
    }
    if (Number.isSafeInteger(report.remainingSeconds)) base.remainingSeconds = report.remainingSeconds;
    if (operation === 'issue') return report.status === 'ok' ? [] : [{ ...base, stage: 'issue' }];
    if (report.status === 'error' || !report.series?.length) {
        if (report.status === 'ok') throw new Error();
        const stage = reason === 'browser' ? 'browser' : reason === 'auth' ? 'relay' : 'published';
        return [{ ...base, stage }];
    }

    const failures = [];
    const success = { source: 'github', version, stage: 'relay', result: 'ok' };
    for (const mode of ['udp', 'tls']) {
        const rows = report.series?.filter(row => row.mode === mode);
        if (!rows?.length) continue;
        const event = relayEvent(base, mode, rows);
        if (event.passed < event.pairs) failures.push(event);
        else if (event.ms !== undefined) success[`${mode}Ms`] = event.ms;
    }
    if (failures.length) return failures;
    if (report.status === 'partial' && base.remainingSeconds < 21600) {
        return [{ ...base, stage: 'published', reason: 'low_ttl' }];
    }
    if (report.status !== 'ok' || success.udpMs === undefined || success.tlsMs === undefined) throw new Error();
    return [success];
}

async function send(data) {
    const payload = {
        website: '373540da-b820-46ac-b09c-0320a4718720',
        hostname: 'ya-gonka.teadev.ru',
        url: '/turnix-health',
        name: 'turnix_health',
        data,
    };
    const response = await fetch('https://gateway.umami.is/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'CarSimulator-TurnixCheck/1.0 (GitHub Actions)' },
        body: JSON.stringify({ type: 'event', payload }),
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error();
}

async function main() {
    if (process.env.GITHUB_ACTIONS !== 'true' || process.env.TURNIX_ENABLED !== 'true') return;
    const [, , operation, file] = process.argv;
    if (!['issue', 'check'].includes(operation) || !file) throw new Error();

    const report = JSON.parse(await readFile(file, 'utf8'));
    const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    if (typeof version !== 'string' || !/^\d{4}\.\d+\.\d+$/.test(version)) throw new Error();
    await Promise.all(events(operation, report, version).map(send));
}

main().catch(() => {
    console.warn('Не удалось отправить результаты Turnix в Umami.');
});
