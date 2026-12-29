import { readTurnixCredentials, turnixUrls } from './turnix.js';

const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
const cloudflareUrls = {
    udp: 'turn:turn.cloudflare.com:3478?transport=udp',
    tcp: 'turn:turn.cloudflare.com:3478?transport=tcp',
    tls: 'turns:turn.cloudflare.com:443?transport=tcp',
};
const results = [];
let active;

function configuration(mode) {
    if (mode === 'local') return { provider: null, options: { iceServers: [] } };
    if (mode === 'direct') {
        return { provider: 'Cloudflare', options: { iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] } };
    }

    const input = JSON.parse(ui.credentials.value);
    const servers = input.iceServers ?? input;
    const list = Array.isArray(servers) ? servers : [servers];
    const cloudflare = list.find(server => [server.urls].flat().includes(cloudflareUrls[mode]));
    const provider = cloudflare ? 'Cloudflare' : 'Turnix';
    const urls = cloudflare ? cloudflareUrls[mode] : turnixUrls[mode];
    const server = cloudflare ?? readTurnixCredentials(input).iceServers[0];
    const { username, credential } = server;
    if (![server.urls].flat().includes(urls) || ![username, credential].every(value => typeof value === 'string' && value.trim())) {
        throw new Error();
    }
    return { provider, options: { iceTransportPolicy: 'relay', iceServers: [{ urls, username, credential }] } };
}

function refresh() {
    const waiting = active?.phase === 'answer';
    ui.access.hidden = !cloudflareUrls[ui.mode.value];
    ui.mode.disabled = ui.credentials.disabled = ui.offer.disabled = ui.clear.disabled = !!active;
    ui.stop.disabled = !active;
    ui.incoming.disabled = ui.accept.disabled = !!active && !waiting;
    ui.accept.textContent = waiting ? 'А · Принять ответ' : 'Б · Принять предложение';
    ui.copy.disabled = !ui.outgoing.value;
    ui.export.disabled = !results.length;
}

function renderReport() {
    const summary = {};
    for (const record of results) {
        if (record.side !== 'A' || record.outcome === 'cancelled') continue;
        const route = record.provider ? `${record.provider} ${record.mode}` : record.mode;
        const counters = summary[route] ??= { attempts: 0, opened: 0 };
        counters.attempts++;
        if (record.opened) counters.opened++;
        counters.openPercent = Math.round(1000 * counters.opened / counters.attempts) / 10;
    }
    ui.report.value = results.length ? JSON.stringify({ summary, results }, null, 2) : '';
    refresh();
}

function setPhase(run, phase, text, timeout) {
    clearTimeout(run.timer);
    run.phase = phase;
    ui.status.textContent = text;
    run.timer = setTimeout(() => finish(run, 'timeout'), timeout);
    refresh();
}

function percentile(sorted, quantile) {
    return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * quantile) - 1] * 10) / 10 : null;
}

function finish(run, outcome) {
    if (active !== run) return;
    active = null;
    clearTimeout(run.timer);
    clearInterval(run.statsTimer);
    clearInterval(run.sendTimer);
    clearTimeout(run.drainTimer);
    run.pc.close();
    const record = run.record;
    record.phase = run.phase;
    record.outcome = outcome;
    record.elapsedMs = Math.round(performance.now() - run.started);
    if (record.side === 'A' && record.opened) {
        const sorted = run.rtts.sort((a, b) => a - b);
        record.echo = {
            sent: run.sent,
            received: sorted.length,
            lossPercent: outcome === 'complete' && run.sent
                ? Math.round(1000 * (run.sent - sorted.length) / run.sent) / 10 : null,
            p50Ms: percentile(sorted, .5),
            p95Ms: percentile(sorted, .95),
        };
    }
    results.push(record);
    ui.incoming.value = ui.outgoing.value = '';
    ui.status.textContent = outcome === 'complete'
        ? 'Замер завершён. Скопируйте сводку.'
        : 'Завершено · ' + run.phase + ' / ' + outcome;
    renderReport();
}

function describeCandidate(candidate) {
    if (!candidate) return null;
    return {
        type: candidate.candidateType ?? null,
        protocol: candidate.protocol ?? null,
        relayProtocol: candidate.relayProtocol ?? null,
    };
}

async function sampleRoute(run) {
    const stats = await run.pc.getStats().catch(() => null);
    if (active !== run || !stats) return;
    const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId);
    const pair = stats.get(transport?.selectedCandidatePairId);
    if (!pair || pair.id === run.lastPair) return;

    run.lastPair = pair.id;
    const local = describeCandidate(stats.get(pair.localCandidateId));
    const remote = describeCandidate(stats.get(pair.remoteCandidateId));
    const relay = local?.type === 'relay' || remote?.type === 'relay';
    run.record.routes.push({
        atMs: Math.round(performance.now() - run.openedAt),
        path: relay ? 'TURN' : local?.type && remote?.type ? 'direct' : 'unknown',
        local, remote,
    });
}

function measure(run) {
    setPhase(run, 'echo', 'Канал открыт. Замер 10 с и ожидание ответов 2 с…', 20000);
    run.sendTimer = setInterval(() => {
        if (active !== run) return;
        if (performance.now() - run.openedAt >= 10000) {
            clearInterval(run.sendTimer);
            run.drainTimer = setTimeout(() => finish(run, 'complete'), 2000);
            return;
        }
        if (run.channel.readyState !== 'open') return finish(run, 'disconnected');
        const sequence = String(run.sent);
        run.pending.set(sequence, performance.now());
        run.channel.send(sequence);
        run.sent++;
    }, 50);
}

function watchChannel(run) {
    const { pc, channel, record } = run;
    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') finish(run, 'connectionFailed');
    };
    pc.onicecandidateerror = event => {
        if (active === run && !record.iceErrors.includes(event.errorCode)) record.iceErrors.push(event.errorCode);
    };
    channel.onclose = () => {
        if (active !== run) return;
        finish(run, record.side === 'B' && record.opened ? 'peerClosed' : 'disconnected');
    };
    channel.onopen = () => {
        if (active !== run) return;
        run.openedAt = performance.now();
        record.opened = true;
        if (record.side === 'A') record.answerToOpenMs = Math.round(run.openedAt - run.answerAt);
        sampleRoute(run);
        run.statsTimer = setInterval(() => sampleRoute(run), 1000);
        if (record.side === 'A') measure(run);
        else setPhase(run, 'echo', 'Канал открыт. Возвращаем эхо…', 25000);
    };
    channel.onmessage = ({ data }) => {
        if (active !== run || typeof data !== 'string' || !/^\d{1,5}$/.test(data)) return;
        if (record.side === 'B') {
            if (channel.readyState === 'open') channel.send(data);
        } else if (run.pending.has(data)) {
            run.rtts.push(performance.now() - run.pending.get(data));
            run.pending.delete(data);
        }
    };
}

function publish(run) {
    if (active !== run || run.phase !== 'gather') return;
    const { pc, record, nonce } = run;
    record.gatherMs = Math.round(performance.now() - run.gatherAt);
    const { type, sdp } = pc.localDescription;
    if (!/^a=candidate:/m.test(sdp)) return finish(run, 'noCandidates');
    ui.outgoing.value = JSON.stringify({ mode: record.mode, provider: record.provider, nonce, type, sdp });
    if (record.side === 'A') setPhase(run, 'answer', 'Передайте предложение Б и вставьте ответ.', 180000);
    else setPhase(run, 'peer', 'Передайте ответ А. Ждём подключения.', 180000);
}

async function start(offer) {
    const mode = ui.mode.value;
    let config;
    try {
        config = configuration(mode);
    } catch {
        ui.status.textContent = 'Проверьте JSON iceServers, выбранный адрес TURN и срок действия данных Turnix.';
        return;
    } finally {
        ui.credentials.value = '';
    }
    const { provider, options } = config;
    if (offer && offer.provider !== provider) {
        ui.status.textContent = 'Выберите одного провайдера на обоих устройствах и повторно вставьте предложение и данные доступа.';
        return;
    }
    let pc;
    try {
        pc = new RTCPeerConnection(options);
    } catch {
        ui.status.textContent = 'Браузер не смог создать подключение WebRTC.';
        return;
    }

    const run = active = {
        pc, started: performance.now(),
        nonce: offer?.nonce ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
        record: { mode, provider, side: offer ? 'B' : 'A', opened: false, iceErrors: [], routes: [] },
        pending: new Map(), rtts: [], sent: 0,
    };
    setPhase(run, 'signaling', 'Подготовка SDP…', 15000);
    try {
        run.channel = pc.createDataChannel('echo', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
        watchChannel(run);
        if (offer) await pc.setRemoteDescription(offer);
        if (active !== run) return;
        run.gatherAt = performance.now();
        setPhase(run, 'gather', 'Сбор кандидатов ICE, до 45 с…', 45000);
        pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') publish(run);
        };
        await pc.setLocalDescription();
        if (pc.iceGatheringState === 'complete') publish(run);
    } catch {
        finish(run, 'sdpFailed');
    }
}

async function accept() {
    const run = active;
    let message;
    try {
        message = JSON.parse(ui.incoming.value);
        if (message.mode !== ui.mode.value || message.type !== (run ? 'answer' : 'offer')
            || typeof message.nonce !== 'string' || (run && (message.nonce !== run.nonce || message.provider !== run.record.provider))
            || typeof message.sdp !== 'string' || !message.sdp.startsWith('v=0')) throw new Error();
    } catch {
        ui.status.textContent = 'Проверьте SDP, маршрут и соответствие ответа предложению.';
        return;
    }
    ui.incoming.value = '';
    if (!run) return start(message);

    run.answerAt = performance.now();
    run.record.manualWaitMs = Math.round(run.answerAt - run.gatherAt - run.record.gatherMs);
    setPhase(run, 'signaling', 'Применяем ответ…', 15000);
    try {
        await run.pc.setRemoteDescription(message);
        if (active === run && !run.record.opened) setPhase(run, 'connect', 'Открываем канал, до 45 с…', 45000);
    } catch {
        finish(run, 'sdpFailed');
    }
}

async function copy(field) {
    try {
        await navigator.clipboard.writeText(field.value);
    } catch {
        field.select();
        ui.status.textContent = 'Скопируйте выделенный текст вручную.';
    }
}

ui.mode.onchange = refresh;
ui.offer.onclick = () => start();
ui.accept.onclick = accept;
ui.stop.onclick = () => finish(active, 'cancelled');
ui.copy.onclick = () => copy(ui.outgoing);
ui.export.onclick = () => copy(ui.report);
ui.clear.onclick = () => {
    results.length = 0;
    ui.credentials.value = ui.incoming.value = '';
    ui.status.textContent = 'Готово к запуску';
    renderReport();
};
window.addEventListener('pagehide', () => {
    if (active) finish(active, 'cancelled');
    ui.credentials.value = ui.incoming.value = '';
});
refresh();
