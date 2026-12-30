import { issueCredentials, revokeCredentials } from './cloudflare.js';
import { TurnBudget } from './budget.js';
import { accessHash, turnAccess, TurnSessions } from './sessions.js';

const minute = 60000;
const issueWindow = 5 * minute;
const renewalWindow = 4 * minute;
const renewalAccept = 'application/json; renewal=1';
const renewalHeader = 'X-Turn-Renewal';
const checkInterval = 30000;

function validOrigin(origin) {
    if (!origin || !URL.canParse(origin)) return false;
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'https:'
        || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

async function readSessionBody(request) {
    if (!request.body || request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return null;
    }
    const bytes = new Uint8Array(4096);
    let length = 0;
    for await (const chunk of request.body) {
        if (length + chunk.length > bytes.length) return null;
        bytes.set(chunk, length);
        length += chunk.length;
    }

    const data = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    if (typeof data?.token !== 'string' || !/^[!-~]{1,2048}$/.test(data.token)) return null;
    return data;
}

async function hasEmptyBody(request) {
    const length = request.headers.get('Content-Length');
    if (request.headers.has('Transfer-Encoding') || (length !== null && length !== '0')) return false;
    if (!request.body) return true;
    if (length === null) return false;

    // В workerd даже при Content-Length: 0 у запроса может быть пустой поток.
    const reader = request.body.getReader();
    try {
        const { done } = await reader.read();
        return done;
    } finally {
        reader.releaseLock();
    }
}

async function requestSession(request, access, gate, remoteip) {
    const body = await readSessionBody(request).catch(() => null);
    if (!body) return reply(400);

    const authorization = request.headers.get('Authorization');
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
    if (authorization !== null && !bearer) return reply(401);

    let invitationHash;
    if (access.mode === 'pilot' && (!bearer || body.invitation !== undefined)) {
        if (typeof body.invitation !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(body.invitation)) return reply(403);
        invitationHash = await accessHash(body.invitation);
        if (!access.invitations.has(invitationHash)) return reply(403);
    }

    return gate.fetch(new Request('https://turn.internal/session', {
        method: 'POST',
        body: JSON.stringify({ token: body.token, remoteip, invitationHash, bearer }),
    }));
}

async function requestCredentials(request, access, gate) {
    if (!await hasEmptyBody(request).catch(() => false)) return reply(400);
    const authorization = request.headers.get('Authorization');
    const bearer = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization)?.[1];
    if (!bearer || (access.useTurnstile && bearer.length !== 43)) return reply(access.useTurnstile ? 401 : 403);
    const hash = await accessHash(bearer);
    if (!access.useTurnstile && !access.invitations.has(hash)) return reply(403);

    const headers = new Headers({ 'X-Access-Hash': hash });
    if (request.headers.get('Accept') === renewalAccept) headers.set('Accept', renewalAccept);
    const renewalId = request.headers.get(renewalHeader);
    if (renewalId !== null) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(renewalId)) {
            return reply(429);
        }
        headers.set(renewalHeader, renewalId);
    }

    return gate.fetch(new Request('https://turn.internal/issue', {
        method: 'POST', headers,
    }));
}

function reply(status, origin, body = null) {
    const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
    if (origin) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set('Access-Control-Allow-Methods', 'POST');
        headers.set('Access-Control-Allow-Headers', `Authorization, Content-Type, ${renewalHeader}`);
    }
    if (body) headers.set('Content-Type', 'application/json');
    return new Response(body, { status, headers });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const session = url.pathname === '/turn-session';
        if ((!session && url.pathname !== '/turn-credentials') || url.search) return reply(404);

        const origin = request.headers.get('Origin');
        if (origin !== env.TURN_ALLOWED_ORIGIN || !validOrigin(origin)) return reply(403);
        if (request.method === 'OPTIONS') return reply(204, origin);
        if (request.method !== 'POST') return reply(405, origin);
        if (env.TURN_ENABLED !== 'true') return reply(503, origin);

        try {
            const access = turnAccess(env);
            if (session && !access.useTurnstile) return reply(403, origin);

            const ip = request.headers.get('CF-Connecting-IP');
            if (access.useTurnstile) {
                if (!ip) return reply(503, origin);
                const limit = await env.TURN_IP_LIMIT.limit({ key: `${url.pathname}:${ip}` });
                if (!limit.success) return reply(429, origin);
            }

            const gate = env.TURN_GATE.getByName('account');
            const response = session
                ? await requestSession(request, access, gate, ip)
                : await requestCredentials(request, access, gate);
            return reply(response.status, origin, response.body);
        } catch {
            return reply(503, origin);
        }
    },
};

function canUseAccount(env) {
    return env.TURN_ENABLED === 'true' && validOrigin(env.TURN_ALLOWED_ORIGIN)
        && /^[0-9a-f]{32}$/.test(env.TURN_KEY_ID) && /^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)
        && Boolean(env.TURN_KEY_API_TOKEN && env.CLOUDFLARE_ANALYTICS_TOKEN);
}

function hasInitialCapacity(attempts, pending, limit, reserve) {
    const renewed = attempts.filter(entry => entry.renewalId).length;
    const remaining = Math.min(pending.length, Math.max(0, reserve - renewed));
    return attempts.length + remaining < limit;
}

function tryReserveIssue(kv, admission, renewalId, access) {
    const { hash, sessionId } = admission;
    const now = Date.now();
    const attempts = (kv.get('attempts') ?? []).filter(entry => now - entry.time < issueWindow);
    const recent = attempts.filter(entry => now - entry.time < minute);
    const own = recent.filter(entry => entry.hash === hash);
    if (attempts.length >= 100 || recent.length >= 48 || own.length >= 20) return false;

    // Запись попытки живёт дольше окна продления и гасит метку до первого await.
    const spent = new Set(attempts.map(entry => entry.renewalId));
    const pending = (kv.get('active') ?? []).filter(entry => entry.renewalId && !spent.has(entry.renewalId)
        && access.allows(entry) && entry.expiresAt > now && entry.expiresAt <= now + renewalWindow + issueWindow);
    if (renewalId !== null) {
        if (!pending.some(entry => entry.hash === hash && entry.sessionId === sessionId && entry.renewalId === renewalId
            && entry.expiresAt <= now + renewalWindow)) return false;
    } else {
        if (!hasInitialCapacity(attempts, pending, 100, 30)) return false;
        const soon = pending.filter(entry => entry.expiresAt <= now + renewalWindow + minute);
        if (!hasInitialCapacity(recent, soon, 48, 30)
            || !hasInitialCapacity(own, soon.filter(entry => entry.hash === hash), 20, 15)) return false;
    }

    attempts.push({ hash, time: now, renewalId });
    kv.put('attempts', attempts);
    return true;
}

export class TurnGate {
    constructor(ctx, env) {
        this.env = env;
        this.storage = ctx.storage;
        this.kv = ctx.storage.kv;
        this.budget = new TurnBudget(env, this.kv);
        this.sessions = undefined;
    }

    async fetch(request) {
        try {
            if (!canUseAccount(this.env)) return reply(503);
            const access = turnAccess(this.env);
            if (access.useTurnstile) this.sessions ??= new TurnSessions(this.storage, this.env);
            if (new URL(request.url).pathname === '/session') {
                if (!access.useTurnstile) return reply(403);
                return await this.sessions.admit(await request.json(), access, this.budget);
            }

            const hash = request.headers.get('X-Access-Hash');
            const admission = access.useTurnstile ? this.sessions.find(hash) : { hash };
            if (!admission || admission.expiresAt <= Date.now()) return reply(401);
            if (!access.allows(admission)) return reply(403);
            const previousId = request.headers.get(renewalHeader);
            if (!tryReserveIssue(this.kv, admission, previousId, access)) return reply(429);
            if (!await this.budget.allowsIssue()) return reply(503);
            if (admission.expiresAt <= Date.now()) return reply(401);

            const renewalId = request.headers.get('Accept') === renewalAccept ? crypto.randomUUID() : undefined;
            const { server, expiresAt } = await issueCredentials(this.env, admission.sessionId ?? renewalId);
            const now = Date.now();
            const active = (this.kv.get('active') ?? []).filter(entry => entry.expiresAt > now);
            active.push({ ...admission, username: server.username, expiresAt, renewalId });
            this.kv.put('active', active);
            if (await this.storage.getAlarm() === null) {
                await this.storage.setAlarm(Date.now() + checkInterval);
            }

            if (!this.budget.isCurrent()) return reply(503);
            if (admission.expiresAt <= Date.now()) return reply(401);
            return Response.json({
                provider: 'cloudflare',
                iceServers: [server],
                expiresAt: new Date(expiresAt).toISOString(),
                renewalId,
                serverTime: renewalId ? new Date(Date.now()).toISOString() : undefined,
            });
        } catch {
            return reply(503);
        }
    }

    async currentAccess() {
        if (!canUseAccount(this.env) || !await this.budget.allowsIssue()) return null;
        return turnAccess(this.env);
    }

    async alarm() {
        const now = Date.now();
        const active = this.kv.get('active') ?? [];
        const pending = active.filter(entry => entry.expiresAt > now);
        if (pending.length !== active.length) this.kv.put('active', pending);
        if (!pending.length) return;

        await this.storage.setAlarm(now + checkInterval);
        const access = await this.currentAccess().catch(() => null);
        if (!/^[0-9a-f]{32}$/.test(this.env.TURN_KEY_ID) || !this.env.TURN_KEY_API_TOKEN) return;

        const blocked = pending.filter(entry => !access?.allows(entry)).slice(0, 24);
        const revoked = new Set();
        await Promise.all(blocked.map(async ({ username }) => {
            if (await revokeCredentials(this.env, username).catch(() => false)) revoked.add(username);
        }));
        if (!blocked.length) return;

        const attempted = new Set(blocked.map(entry => entry.username));
        const current = this.kv.get('active').filter(entry => !attempted.has(entry.username));
        this.kv.put('active', current.concat(blocked.filter(entry => !revoked.has(entry.username))));
    }
}
