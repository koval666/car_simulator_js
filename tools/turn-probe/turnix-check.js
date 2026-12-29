import { readFile } from 'node:fs/promises';
import { readTurnixCredentials, turnixUrls } from './turnix.js';

async function runSeries({ mode, pairs, server }) {
    const report = { mode, pairs, ready: 0, passed: 0, failures: {}, iceErrors: {}, iceStates: {}, rttMs: null };
    const peers = [];
    const setupDeadline = performance.now() + 30000;
    const count = (counts, key) => counts[key] = (counts[key] ?? 0) + 1;

    async function until(condition, deadline) {
        while (!condition()) {
            if (performance.now() >= deadline) throw new Error();
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }

    function createPeer() {
        const pc = new RTCPeerConnection({ iceServers: [server], iceTransportPolicy: 'relay' });
        peers.push(pc);
        pc.onicecandidateerror = event => count(report.iceErrors, event.errorCode);
        return pc;
    }

    async function signal(from, to) {
        await from.setLocalDescription();
        await until(() => from.iceGatheringState === 'complete', setupDeadline);
        if (!/^a=candidate:.* typ relay\b/m.test(from.localDescription.sdp)) throw new Error();
        await to.setRemoteDescription(from.localDescription);
    }

    function isConnected(pc) {
        return ['connected', 'completed'].includes(pc.iceConnectionState) && pc.connectionState === 'connected';
    }

    async function hasExpectedRoute(pc) {
        const stats = await pc.getStats();
        const transport = [...stats.values()].find(entry => entry.type === 'transport' && entry.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        const local = stats.get(pair?.localCandidateId);
        const remote = stats.get(pair?.remoteCandidateId);
        return isConnected(pc) && pair?.state === 'succeeded' && local?.candidateType === 'relay'
            && remote?.candidateType === 'relay' && local.relayProtocol === mode;
    }

    async function prepare(id) {
        const a = createPeer();
        const b = createPeer();
        const options = { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 };
        const sender = a.createDataChannel('echo', options);
        const receiver = b.createDataChannel('echo', options);
        const ready = () => isConnected(a) && isConnected(b)
            && sender.readyState === 'open' && receiver.readyState === 'open';
        let phase = 'offer';
        try {
            await signal(a, b);
            phase = 'answer';
            await signal(b, a);
            phase = 'open';
            await until(ready, setupDeadline);
            return { a, b, sender, receiver, ready, payload: 'ping-' + id };
        } catch {
            count(report.failures, phase);
            return null;
        }
    }

    async function measure(pair, deadline) {
        const { a, b, sender, receiver, ready, payload } = pair;
        if (!ready()) {
            count(report.failures, 'barrier');
            return null;
        }
        report.ready++;
        let phase = 'echo';
        let elapsed;
        try {
            receiver.onmessage = event => {
                if (event.data === payload && receiver.readyState === 'open') receiver.send(payload);
            };
            sender.onmessage = event => {
                if (event.data === payload) elapsed = performance.now() - sentAt;
            };
            const sentAt = performance.now();
            sender.send(payload);
            await until(() => elapsed !== undefined, deadline);
            if (!Number.isFinite(elapsed) || sentAt + elapsed > deadline) throw new Error();

            phase = 'route';
            const routes = await Promise.all([hasExpectedRoute(a), hasExpectedRoute(b)]);
            if (!routes.every(Boolean)) throw new Error();
            report.passed++;
            return Math.round(elapsed * 10) / 10;
        } catch {
            count(report.failures, phase);
            return null;
        }
    }

    try {
        const prepared = await Promise.all(Array.from({ length: pairs }, (_, index) => prepare(index)));
        const deadline = performance.now() + 5000;
        const samples = await Promise.all(prepared.filter(Boolean).map(pair => measure(pair, deadline)));
        const times = samples.filter(Number.isFinite).sort((a, b) => a - b);
        if (times.length) {
            const percentile = fraction => times[Math.ceil(times.length * fraction) - 1];
            report.rttMs = { p50: percentile(0.5), p95: percentile(0.95), max: times.at(-1) };
        }
        for (const pc of peers) count(report.iceStates, pc.iceConnectionState);
        return report;
    } finally {
        for (const pc of peers) pc.close();
    }
}

function parseArguments(args) {
    const series = args.includes('--series');
    const input = args.filter(arg => arg !== '--series');
    const sizes = series ? [4, 8, 16] : [1];
    if (input.length === 2 && input[0] === '--published') {
        const url = new URL(input[1]);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
            || !url.pathname.endsWith('/turn.json')) throw new Error();
        return { sizes, url };
    }
    if (input.length > 1 || input[0]?.startsWith('-')) throw new Error();
    return { sizes, path: input[0] ?? 'dist/turn.json' };
}

async function checkSeries(page, server, mode, pairs) {
    let timer;
    try {
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error()), 45000);
        });
        const options = { mode, pairs, server: { ...server, urls: [turnixUrls[mode]] } };
        return await Promise.race([page.evaluate(runSeries, options), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

const report = { status: 'error', remainingSeconds: null, series: [] };
let step = 'arguments';

async function loadCredentials({ url, path }) {
    let raw;
    if (url) {
        step = 'network';
        const response = await fetch(url, {
            redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000),
        });
        report.httpStatus = response.status;
        if (!response.ok) {
            step = 'http';
            throw new Error();
        }
        raw = await response.text();
    } else {
        step = 'file';
        raw = await readFile(path, 'utf8');
    }

    step = 'invalid';
    const data = JSON.parse(raw);
    const expiry = typeof data?.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
    if (Number.isFinite(expiry)) {
        report.remainingSeconds = Math.floor((expiry - Date.now()) / 1000);
        if (report.remainingSeconds <= 0) {
            step = 'expired';
            throw new Error();
        }
    }
    const [server] = readTurnixCredentials(data).iceServers;
    if (!['udp', 'tls'].every(mode => server.urls.includes(turnixUrls[mode]))) throw new Error();
    return { server, expiry };
}

async function check() {
    const input = parseArguments(process.argv.slice(2));
    const { server, expiry } = await loadCredentials(input);
    step = 'browser';
    delete process.env.TURNIX_API_TOKEN;
    delete process.env.DEBUG;
    const { chromium } = await import('playwright-core');
    const chrome = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' };
    const browser = await chromium.launch({ ...chrome, headless: true });
    try {
        const page = await browser.newPage();
        for (const mode of ['udp', 'tls']) {
            for (const pairs of input.sizes) {
                report.series.push(await checkSeries(page, server, mode, pairs));
                report.remainingSeconds = Math.floor((expiry - Date.now()) / 1000);
                if (report.remainingSeconds <= 0) {
                    step = 'expired';
                    throw new Error();
                }
            }
        }
    } finally {
        await browser.close();
    }

    if (report.series.every(item => !item.passed)) {
        if (report.series.some(item => item.iceErrors[401] || item.iceErrors[441])) {
            step = 'auth';
            throw new Error();
        }
        return 'failed';
    }
    if (report.remainingSeconds < 21600 || report.series.some(item => item.passed !== item.pairs)) return 'partial';
    return 'ok';
}

try {
    report.status = await check();
} catch {
    report.error = step;
}
console.log(JSON.stringify(report));
process.exitCode = { ok: 0, failed: 1, partial: 2, error: 3 }[report.status];
