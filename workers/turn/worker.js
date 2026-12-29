import { issueCredentials, revokeCredentials } from './cloudflare.js';
import { TurnBudget } from './budget.js';

const minute = 60000;
const checkInterval = 30000;

function validOrigin(origin) {
    if (!origin || !URL.canParse(origin)) return false;
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'https:'
        || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

function invitations(env) {
    const hashes = JSON.parse(env.TURN_INVITATION_HASHES);
    if (!Array.isArray(hashes) || hashes.some(hash => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) throw new Error();
    return new Set(hashes);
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

async function invitationHash(request) {
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.get('Authorization'));
    if (!match) return null;

    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1]));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function reply(status, origin, body = null) {
    const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
    if (origin) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set('Access-Control-Allow-Methods', 'POST');
        headers.set('Access-Control-Allow-Headers', 'Authorization');
    }
    if (body) headers.set('Content-Type', 'application/json');
    return new Response(body, { status, headers });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== '/turn-credentials' || url.search) return reply(404);

        const origin = request.headers.get('Origin');
        if (origin !== env.TURN_ALLOWED_ORIGIN || !validOrigin(origin)) return reply(403);
        if (request.method === 'OPTIONS') return reply(204, origin);
        if (request.method !== 'POST') return reply(405, origin);
        if (!await hasEmptyBody(request).catch(() => false)) return reply(400, origin);
        if (env.TURN_ENABLED !== 'true') return reply(503, origin);

        try {
            const hash = await invitationHash(request);
            if (!hash || !invitations(env).has(hash)) return reply(403, origin);

            const gate = env.TURN_GATE.getByName('account');
            const response = await gate.fetch(new Request('https://turn.internal/issue', {
                method: 'POST',
                headers: { 'X-Invitation-Hash': hash },
            }));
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

function tryReserveIssue(kv, hash) {
    const now = Date.now();
    const attempts = (kv.get('attempts') ?? []).filter(entry => now - entry.time < minute);
    if (attempts.length >= 48 || attempts.filter(entry => entry.hash === hash).length >= 20) {
        return false;
    }

    attempts.push({ hash, time: now });
    kv.put('attempts', attempts);
    return true;
}

export class TurnGate {
    constructor(ctx, env) {
        this.env = env;
        this.storage = ctx.storage;
        this.kv = ctx.storage.kv;
        this.budget = new TurnBudget(env, this.kv);
    }

    async fetch(request) {
        try {
            if (!canUseAccount(this.env)) return reply(503);
            const hash = request.headers.get('X-Invitation-Hash');
            if (!invitations(this.env).has(hash)) return reply(403);
            if (!tryReserveIssue(this.kv, hash)) return reply(429);
            if (!await this.budget.allowsIssue()) return reply(503);

            const { server, expiresAt } = await issueCredentials(this.env);
            const active = this.kv.get('active') ?? [];
            active.push({ hash, username: server.username, expiresAt });
            this.kv.put('active', active);
            if (await this.storage.getAlarm() === null) {
                await this.storage.setAlarm(Date.now() + checkInterval);
            }

            if (!this.budget.isCurrent()) return reply(503);
            return Response.json({
                provider: 'cloudflare',
                iceServers: [server],
                expiresAt: new Date(expiresAt).toISOString(),
            });
        } catch {
            return reply(503);
        }
    }

    async allowedInvitations() {
        if (!canUseAccount(this.env) || !await this.budget.allowsIssue()) return new Set();
        return invitations(this.env);
    }

    async alarm() {
        const now = Date.now();
        const active = this.kv.get('active') ?? [];
        const pending = active.filter(entry => entry.expiresAt > now);
        if (pending.length !== active.length) this.kv.put('active', pending);
        if (!pending.length) return;

        await this.storage.setAlarm(now + checkInterval);
        const allowed = await this.allowedInvitations().catch(() => new Set());
        if (!/^[0-9a-f]{32}$/.test(this.env.TURN_KEY_ID) || !this.env.TURN_KEY_API_TOKEN) return;

        const blocked = pending.filter(entry => !allowed.has(entry.hash)).slice(0, 24);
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
