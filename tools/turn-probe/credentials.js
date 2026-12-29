const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: token } = process.env;

async function requestCredentials() {
    if (!id || !token) {
        throw new Error('Задайте TURN_KEY_ID и TURN_KEY_API_TOKEN в окружении.');
    }

    const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`;
    const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 600 }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
    }).catch(() => null);

    if (!response?.ok) {
        throw new Error(`Не удалось получить временный доступ (${response?.status ?? 'сеть или тайм-аут'}).`);
    }

    const result = await response.json().catch(() => null);
    if (!Array.isArray(result?.iceServers)) {
        throw new Error('Неожиданный ответ Cloudflare.');
    }

    const iceServers = result.iceServers
        .filter(server => server?.username && server.credential)
        .map(({ urls, username, credential }) => ({ urls, username, credential }));
    if (!iceServers.length || iceServers.some(server => server.credential === token)) {
        throw new Error('Отсутствуют временные данные TURN.');
    }
    return { iceServers };
}

try {
    console.log(JSON.stringify(await requestCredentials()));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
