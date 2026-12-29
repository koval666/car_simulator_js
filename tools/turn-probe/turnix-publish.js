import { rename, rm, writeFile } from 'node:fs/promises';
import { readTurnixCredentials } from './turnix.js';

const ttl = 43200;
const report = { status: 'error' };
let step = 'token';

function httpReason(status) {
    if (status === 401) return 'auth';
    if (status === 403) return 'forbidden';
    if (status === 422) return 'region';
    if (status === 429) return 'quota';
    return status >= 500 ? 'upstream' : 'http';
}

async function requestCredentials(token) {
    step = 'network';
    const response = await fetch('https://turnix.io/api/v1/credentials/ice', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl, fixed_region: 'eu-central' }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
    });
    report.httpStatus = response.status;
    if (!response.ok) {
        step = httpReason(response.status);
        throw new Error();
    }

    step = 'invalid';
    const body = await response.json();
    const expiry = typeof body?.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
    const remainingSeconds = Math.floor((expiry - Date.now()) / 1000);
    if (remainingSeconds <= 0) {
        step = 'expired';
        throw new Error();
    }
    if (remainingSeconds > ttl + 60) throw new Error();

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

    const json = await requestCredentials(token);
    step = 'write';
    await writeCredentials(json);
    report.status = 'ok';
} catch (error) {
    report.error = error?.name === 'TimeoutError' ? 'timeout' : step;
    process.exitCode = 1;
}
console.log(JSON.stringify(report));
