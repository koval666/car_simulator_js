import { rename, rm, writeFile } from 'node:fs/promises';
import { readTurnixCredentials, turnixTimestamp, turnixTtlSeconds } from './turnix.js';

const usageThreshold = 0.8;
const report = { status: 'error' };
let step = 'token';

function httpReason(status) {
    if (status === 401) return 'auth';
    if (status === 403) return 'forbidden';
    if (status === 422) return 'region';
    if (status === 429) return 'quota';
    return status >= 500 ? 'upstream' : 'http';
}

async function requestTurnix(token, operation) {
    const usage = operation === 'usage';
    report.request = operation;
    delete report.httpStatus;
    step = 'network';
    const path = usage ? 'usage/current' : 'credentials/ice';
    const response = await fetch('https://turnix.io/api/v1/' + path, {
        method: usage ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: usage ? undefined : JSON.stringify({ ttl: turnixTtlSeconds, fixed_region: 'eu-central' }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
    });
    report.httpStatus = response.status;
    if (!response.ok) {
        step = httpReason(response.status);
        throw new Error();
    }

    step = usage ? 'usage' : 'invalid';
    return response.json();
}

function checkQuota(data) {
    const now = Date.now();
    const used = data?.current_period_usage_gb;
    const limit = data?.limit_before_avarage_gb;
    if (!(turnixTimestamp(data?.current_period_start) <= now && now < turnixTimestamp(data?.current_period_end))
        || !Number.isFinite(used) || used < 0 || !Number.isFinite(limit) || limit <= 0
        || typeof data.current_plan !== 'string' || typeof data.is_overage_available !== 'boolean') {
        throw new Error();
    }

    report.usageGb = used;
    report.limitGb = limit;
    if (data.current_plan !== 'FREE' || data.is_overage_available) {
        step = 'plan';
        throw new Error();
    }
    if (used >= limit * usageThreshold) {
        step = 'reserve';
        throw new Error();
    }
}

function prepareCredentials(body, token) {
    const expiry = turnixTimestamp(body?.expiresAt);
    const remainingSeconds = Math.floor((expiry - Date.now()) / 1000);
    if (remainingSeconds <= 0) {
        step = 'expired';
        throw new Error();
    }
    if (remainingSeconds > turnixTtlSeconds + 60) throw new Error();

    const data = readTurnixCredentials(body);
    const json = JSON.stringify(data);
    if (json.includes(token)) throw new Error();
    report.remainingSeconds = remainingSeconds;
    return json;
}

async function writeCredentials(json) {
    const temporary = 'dist/.turn.json.tmp';
    try {
        await writeFile(temporary, json);
        await rename(temporary, 'dist/turn.json');
    } finally {
        await rm(temporary, { force: true });
    }
}

try {
    const token = process.env.TURNIX_API_TOKEN?.trim();
    if (!token) throw new Error();

    checkQuota(await requestTurnix(token, 'usage'));
    const json = prepareCredentials(await requestTurnix(token, 'credentials'), token);
    step = 'write';
    await writeCredentials(json);
    report.status = 'ok';
} catch (error) {
    report.error = error?.name === 'TimeoutError' ? 'timeout' : step;
    process.exitCode = 1;
    if (['plan', 'quota', 'reserve'].includes(report.error)) {
        const unavailable = report.error === 'plan' ? 'plan' : 'quota';
        try {
            await writeCredentials(JSON.stringify({ unavailable }));
        } catch {
            report.error = 'write';
        }
    }
}
console.log(JSON.stringify(report));
