import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const VPS_HOST = '85.143.173.33';

export function sshArgs(command) {
    return [
        '-F', 'none', '-T', '-4', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5',
        '-o', 'ServerAliveCountMax=2', '-i', join(homedir(), '.ssh', 'ya-gonka-vps'),
        `root@${VPS_HOST}`, command
    ];
}

export function channelStages(smoke = false) {
    const stages = [];
    for (const protocol of ['tcp', 'udp']) {
        const rates = smoke ? [1] : protocol === 'tcp' ? [36] : [5, 10, 20, 36];
        for (const rate of rates) {
            for (const direction of ['rx', 'tx', 'both']) {
                const targetMbps = direction === 'both' ? Math.min(rate, 25) : rate;
                stages.push({ protocol, direction, targetMbps, seconds: smoke ? 2 : 5 });
            }
        }
    }
    return stages.map((stage, index) => ({ ...stage, index: index + 1, total: stages.length }));
}

export function parseIperf(json, protocol, direction) {
    const test = json?.start?.test_start;
    const received = json?.end?.sum_received;
    const udp = protocol === 'udp';
    if (json?.error || test?.protocol !== protocol.toUpperCase() || !['rx', 'tx'].includes(direction)
        || Number(test.reverse) !== Number(direction === 'tx')
        || !Number.isSafeInteger(received?.bytes) || received.bytes < 0
        || !Number.isFinite(received.bits_per_second) || received.bits_per_second < 0
        || (udp && (!Number.isFinite(received.jitter_ms) || received.jitter_ms < 0
            || !Number.isFinite(received.lost_percent) || received.lost_percent < 0 || received.lost_percent > 100))) {
        throw new Error('В ответе iperf3 нет корректной статистики получателя.');
    }
    return {
        mbps: received.bits_per_second / 1e6,
        bytes: received.bytes,
        lossPercent: udp ? received.lost_percent : null,
        jitterMs: udp ? received.jitter_ms : null
    };
}

function runClient(iperf, stage, direction, port, signal) {
    const { protocol, targetMbps, seconds } = stage;
    const args = [
        '-4', '-c', VPS_HOST, '-p', String(port), '-J', '-b', `${targetMbps}M`, '-t', String(seconds),
        '--connect-timeout', '4000', '-l', protocol === 'udp' ? '1200' : '16384'
    ];
    if (protocol === 'udp') args.push('-u');
    if (direction === 'tx') args.push('-R');

    return new Promise((resolve, reject) => {
        const options = { windowsHide: true, signal, timeout: (seconds + 10) * 1000, maxBuffer: 262144 };
        execFile(iperf, args, options, (error, stdout) => {
            if (error) return reject(new Error('Не удалось выполнить iperf3. Проверьте доступность порта и маршрут без VPN.'));
            try {
                resolve(parseIperf(JSON.parse(stdout), protocol, direction));
            } catch {
                reject(new Error('Не удалось прочитать статистику получателя iperf3.'));
            }
        });
    });
}

function serverCommand(smoke, length) {
    const table = 'ya_channel_' + randomBytes(10).toString('hex');
    return [
        'systemd-run --quiet --wait --pipe --collect --unit=ya-turn-channel',
        '--setenv=SSH_CONNECTION -p PrivateTmp=yes -p NoNewPrivileges=yes -p LimitCORE=0',
        `-p RuntimeMaxSec=${smoke ? 80 : 230} -p TimeoutStopSec=3`,
        `-p 'ExecStopPost=/usr/sbin/nft destroy table inet ${table}'`,
        "/usr/bin/python3 -IBu -c 'import sys; exec(sys.stdin.buffer.read(int(sys.argv[3])))'",
        table, smoke ? 'smoke' : 'full', length
    ].join(' ');
}

const errors = {
    busy: 'На VPS есть активные выделения TURN или посторонний трафик. Повторите в период простоя.',
    public: 'Публичная выдача TURN открыта. Замер остановлен.',
    iperf: 'На VPS не удалось запустить или завершить одноразовый сервер iperf3.',
    failed: 'Не удалось проверить условия замера или защиту портов на VPS.'
};

async function readServer(lines) {
    const { value, done } = await lines.next();
    if (done) throw new Error('Соединение с VPS закрыто. Проверьте SSH, ключ хоста и отсутствие другого замера.');
    let reply;
    try {
        reply = JSON.parse(value);
    } catch {
        throw new Error(errors.failed);
    }
    if (reply?.error) throw new Error(Object.hasOwn(errors, reply.error) ? errors[reply.error] : errors.failed);
    return reply;
}

async function measureStage(iperf, stage, ssh, lines, onStage, signal) {
    const directions = stage.direction === 'both' ? ['rx', 'tx'] : [stage.direction];
    ssh.stdin.write(directions.length + '\n');
    const { ports } = await readServer(lines);
    if (!Array.isArray(ports) || ports.length !== directions.length || new Set(ports).size !== ports.length
        || ports.some(port => !Number.isInteger(port) || port < 20000 || port >= 30000)) {
        throw new Error(errors.failed);
    }

    onStage({ ...stage });
    const clients = directions.map((direction, index) => runClient(iperf, stage, direction, ports[index], signal));
    const [reply, ...results] = await Promise.all([readServer(lines), ...clients]);
    if (reply?.done !== true) throw new Error(errors.failed);
    const result = { ...stage, rx: null, tx: null };
    directions.forEach((direction, index) => { result[direction] = results[index]; });
    return result;
}

export async function measureChannel({ iperf, smoke = false, onStage = () => {}, onResult = () => {}, signal }) {
    const source = await readFile(new URL('./vpsChannel.py', import.meta.url));
    const clients = new AbortController();
    const ssh = spawn('ssh.exe', sshArgs(serverCommand(smoke, source.length)), {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: smoke ? 90000 : 240000
    });
    const closed = new Promise(resolve => ssh.once('close', resolve));
    const cancel = () => {
        clients.abort();
        ssh.kill();
    };
    ssh.on('error', () => clients.abort());
    ssh.stdin.on('error', cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    const lines = createInterface({ input: ssh.stdout })[Symbol.asyncIterator]();
    try {
        signal?.throwIfAborted();
        ssh.stdin.write(source);
        const stages = [];
        for (const stage of channelStages(smoke)) {
            const result = await measureStage(iperf, stage, ssh, lines, onStage, clients.signal);
            stages.push(result);
            onResult(result);
        }
        ssh.stdin.end();
        if (await closed !== 0) throw new Error('Не удалось подтвердить завершение замера и очистку на VPS.');
        return { stages };
    } finally {
        signal?.removeEventListener('abort', cancel);
        clients.abort();
        ssh.stdin.end();
        const timeout = setTimeout(() => ssh.kill(), 4000);
        await closed;
        clearTimeout(timeout);
    }
}
