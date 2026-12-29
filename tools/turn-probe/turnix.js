export const turnixTtlSeconds = 43200;
export const turnixUrls = {
    udp: 'turn:eu-central.turnix.io:3478?transport=udp',
    tcp: 'turn:eu-central.turnix.io:3478?transport=tcp',
    tls: 'turns:eu-central.turnix.io:443?transport=tcp',
};

export function turnixTimestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(value)) return NaN;

    const time = Date.parse(value);
    if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(value.slice(0, 19))) return NaN;
    return time;
}

export function readTurnixCredentials({ iceServers, expiresAt }) {
    if (!(turnixTimestamp(expiresAt) > Date.now()) || !Array.isArray(iceServers)) {
        throw new Error('Отсутствуют действующие данные Turnix.');
    }

    const servers = iceServers.filter(server => !(Array.isArray(server?.urls)
        && server.urls.length === 1 && server.urls[0] === 'stun:stun.turnix.io:3478'));
    const { urls, username, credential } = servers[0] ?? {};
    const supported = Object.values(turnixUrls);
    if (servers.length !== 1 || ![username, credential].every(value => typeof value === 'string' && /^\S+$/.test(value))
        || !Array.isArray(urls) || urls.some(url => !supported.includes(url) && url !== 'turns:eu-central.turnix.io:443?transport=udp')) {
        throw new Error('Проверьте адреса и реквизиты Turnix.');
    }

    const routes = supported.filter(url => urls.includes(url));
    if (!routes.length) throw new Error('Нет подходящих маршрутов Turnix.');
    return { iceServers: [{ urls: routes, username, credential }], expiresAt };
}
