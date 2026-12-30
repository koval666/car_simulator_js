const minute = 60000;
const sessionLifetime = 120 * minute;
const lateRenewalWindow = 15 * minute;
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function accessHash(value) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function newSessionToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').slice(0, -1);
}

function readSet(value, pattern) {
    const entries = JSON.parse(value);
    if (!Array.isArray(entries) || entries.some(item => typeof item !== 'string' || !pattern.test(item))) {
        throw new Error();
    }
    return new Set(entries);
}

export function turnAccess(env) {
    const mode = env.TURN_ACCESS_MODE ?? 'invitation';
    if (!['invitation', 'pilot', 'public'].includes(mode)) throw new Error();
    const useTurnstile = mode !== 'invitation';
    if (useTurnstile && !env.TURNSTILE_SECRET_KEY) throw new Error();

    const invitations = mode === 'public' ? null : readSet(env.TURN_INVITATION_HASHES, /^[0-9a-f]{64}$/);
    const blocked = readSet(env.TURN_BLOCKED_SESSION_IDS ?? '[]', sessionIdPattern);
    return {
        mode,
        invitations,
        useTurnstile,
        allows(entry) {
            if ((entry.mode ?? 'invitation') !== mode) return false;
            if (invitations && !invitations.has(entry.hash)) return false;
            return !useTurnstile || (entry.origin === env.TURN_ALLOWED_ORIGIN && !blocked.has(entry.sessionId));
        },
    };
}

function reserveVerification(kv, hash, renewing) {
    // Siteverify может принять один токен дважды до синхронизации узлов Cloudflare.
    const now = Date.now();
    const attempts = (kv.get('verifications') ?? []).filter(entry => now - entry.time < 5 * minute);
    if (attempts.some(entry => entry.hash === hash)) return 403;
    const recent = attempts.filter(entry => now - entry.time < minute);
    if (recent.length >= 48 || (!renewing && recent.filter(entry => !entry.renewing).length >= 36)) return 429;
    attempts.push({ hash, renewing, time: now });
    kv.put('verifications', attempts);
    return 200;
}

async function verifyTurnstile(env, token, remoteip) {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip }),
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return 503;
    const result = await response.json();
    if (result.success !== true) {
        const errors = result['error-codes'];
        return Array.isArray(errors) && errors.some(code => code === 'invalid-input-response'
            || code === 'timeout-or-duplicate') ? 403 : 503;
    }
    return result.action === 'turn' && result.hostname === new URL(env.TURN_ALLOWED_ORIGIN).hostname ? 200 : 403;
}

export class TurnSessions {
    constructor(storage, env) {
        this.env = env;
        this.kv = storage.kv;
        this.sql = storage.sql;
        this.sql.exec(`
            CREATE TABLE IF NOT EXISTS turn_sessions (
                tokenHash TEXT PRIMARY KEY, sessionId TEXT NOT NULL, hash TEXT NOT NULL,
                mode TEXT NOT NULL, origin TEXT NOT NULL, expiresAt INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS turn_sessions_expiry ON turn_sessions(expiresAt);
        `);
    }

    find(tokenHash) {
        return this.sql.exec(`
            SELECT sessionId, hash, mode, origin, expiresAt FROM turn_sessions WHERE tokenHash = ?
        `, tokenHash).toArray()[0];
    }

    async admit({ token, remoteip, invitationHash, bearer }, access, budget) {
        const session = bearer ?? newSessionToken();
        const tokenHash = await accessHash(session);
        const previous = bearer ? this.find(tokenHash) : null;
        if (bearer && (!previous || previous.expiresAt + lateRenewalWindow <= Date.now())) {
            return new Response(null, { status: 401 });
        }

        const sessionId = previous?.sessionId ?? crypto.randomUUID();
        const hash = previous?.hash ?? invitationHash ?? tokenHash;
        const mode = access.mode;
        const origin = this.env.TURN_ALLOWED_ORIGIN;
        if (!access.allows(previous ?? { sessionId, mode, origin, hash })
            || (invitationHash && invitationHash !== hash)) return new Response(null, { status: 403 });

        const reserved = reserveVerification(this.kv, await accessHash(token), Boolean(previous));
        if (reserved !== 200) return new Response(null, { status: reserved });
        const verified = await verifyTurnstile(this.env, token, remoteip);
        if (verified !== 200) return new Response(null, { status: verified });
        if (!await budget.allowsIssue()) return new Response(null, { status: 503 });

        const now = Date.now();
        if (previous && previous.expiresAt + lateRenewalWindow <= now) return new Response(null, { status: 401 });
        const expiresAt = now + sessionLifetime;
        this.sql.exec('DELETE FROM turn_sessions WHERE expiresAt <= ?', now - lateRenewalWindow);
        this.sql.exec(`
            INSERT INTO turn_sessions (tokenHash, sessionId, hash, mode, origin, expiresAt)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(tokenHash) DO UPDATE SET expiresAt = excluded.expiresAt
        `, tokenHash, sessionId, hash, mode, origin, expiresAt);
        return Response.json({
            session,
            sessionId,
            expiresAt: new Date(expiresAt).toISOString(),
            serverTime: new Date(now).toISOString(),
        });
    }
}
