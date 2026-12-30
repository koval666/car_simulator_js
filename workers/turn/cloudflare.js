const turnUrls = new Set([
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turn:turn.cloudflare.com:3478?transport=tcp',
    'turns:turn.cloudflare.com:443?transport=tcp',
]);
const ttl = 900;

function post(url, token, body, timeout) {
    return fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
    });
}

function credentialsUrl(env) {
    return `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials`;
}

function isTemporaryValue(value, env) {
    return typeof value === 'string' && /^[!-~]{1,512}$/.test(value)
        && value !== env.TURN_KEY_API_TOKEN && value !== env.CLOUDFLARE_ANALYTICS_TOKEN
        && value !== env.TURN_KEY_ID && value !== env.CLOUDFLARE_ACCOUNT_ID && value !== env.TURNSTILE_SECRET_KEY;
}

export async function issueCredentials(env, customIdentifier = crypto.randomUUID()) {
    const expiresAt = Date.now() + ttl * 1000;
    const response = await post(`${credentialsUrl(env)}/generate-ice-servers`,
        env.TURN_KEY_API_TOKEN, { ttl, customIdentifier }, 1000);
    if (!response.ok) throw new Error();

    const { iceServers } = await response.json();
    const servers = iceServers.filter(server => server.username || server.credential);
    if (servers.length !== 1) throw new Error();

    const { username, credential, urls } = servers[0];
    if (!isTemporaryValue(username, env) || !isTemporaryValue(credential, env)
        || username === '.' || username === '..' || !Array.isArray(urls)) throw new Error();

    const allowed = urls.filter(url => turnUrls.has(url));
    if (!allowed.length) throw new Error();

    return { customIdentifier, expiresAt, server: { username, credential, urls: allowed } };
}

export async function revokeCredentials(env, username) {
    const url = `${credentialsUrl(env)}/${encodeURIComponent(username)}/revoke`;
    const response = await post(url, env.TURN_KEY_API_TOKEN, undefined, 2000);
    return response.status === 204;
}

function utc(time) {
    return new Date(time).toISOString().replace('.000Z', 'Z');
}

export async function readDailyUsage(env, windows) {
    const sums = windows.map(({ start, end }, index) => `
        day${index}: callsTurnUsageAdaptiveGroups(
            limit: 1
            filter: { datetime_geq: "${utc(start)}", datetime_lt: "${utc(end)}" }
        ) { sum { egressBytes } }`);
    const query = `query {
        viewer { accounts(filter: { accountTag: "${env.CLOUDFLARE_ACCOUNT_ID}" }) {
            ${sums.join('\n')}
        } }
    }`;

    const response = await post('https://api.cloudflare.com/client/v4/graphql',
        env.CLOUDFLARE_ANALYTICS_TOKEN, { query }, 1000);
    const time = Date.parse(response.headers.get('Date'));
    if (!response.ok || !Number.isFinite(time) || Math.abs(Date.now() - time) > 60000) {
        throw new Error();
    }

    const { data, errors } = await response.json();
    const accounts = data?.viewer?.accounts;
    if ((errors != null && (!Array.isArray(errors) || errors.length))
        || !Array.isArray(accounts) || accounts.length !== 1) throw new Error();

    return windows.map((_, index) => {
        const groups = accounts[0][`day${index}`];
        if (!Array.isArray(groups) || groups.length > 1) throw new Error();
        if (!groups.length) return 0;

        const bytes = groups[0].sum.egressBytes;
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error();
        return bytes;
    });
}
