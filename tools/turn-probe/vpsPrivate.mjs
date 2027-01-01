import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { sshArgs, VPS_HOST } from './vpsChannel.mjs'

const reasons = {
    busy: 'На VPS есть посторонняя нагрузка или параллельная выдача TURN.',
    public: 'Публичная выдача TURN открыта.',
    stale: 'Нет свежего состояния допуска TURN.',
    blocked: 'Монитор VPS заблокировал допуск TURN. В observe также учитывается порог 32 Мбит/с в сумме.',
    observe: 'Для замера пропускной способности нужен режим observe.',
    issuer: 'Не удалось получить закрытые реквизиты TURN.',
    monitor: 'Не удалось получить корректные показания VPS.',
    ssh: 'Прервано подключение к VPS. Проверьте SSH и ключ хоста.',
    stopped: 'Закрытый замер TURN остановлен.'
}

const sampleFields = [
    'rxMbps', 'txMbps', 'cpuPercent', 'ramPercent', 'allocations', 'rxDrops', 'txDrops', 'rxErrors', 'txErrors'
]

function readSample(data, capacity, clock) {
    const sample = { timestampMs: Date.now() }
    for (const name of sampleFields) {
        if (!Number.isFinite(data[name]) || data[name] < 0) throw new Error(reasons.monitor)
        sample[name] = data[name]
    }
    if (capacity) {
        if (!Number.isFinite(data.clockMs) || !(data.durationMs > 0) || !Number.isFinite(data.durationMs)
            || typeof data.blocked !== 'boolean') throw new Error(reasons.monitor)
        for (const name of ['coturnCpuPercent', 'stealPercent']) {
            const value = data[name]
            if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100)) throw new Error(reasons.monitor)
            sample[name] = value
        }
        sample.durationMs = data.durationMs
        sample.blocked = data.blocked
        if (clock) {
            // The VPS read its monotonic clock between request and reply. Bound both
            // endpoints in Chrome wall time without assuming synchronized machines.
            const elapsedMs = data.clockMs - clock.remoteMs
            sample.earliestStartMs = clock.beforeMs + elapsedMs - data.durationMs
            sample.latestEndMs = clock.afterMs + elapsedMs
        }
    }
    return sample
}

export function privateTurnStopReason(sample, idle = false, capacity = false, observeCpu = false) {
    const limit = capacity ? 48 : 35
    if (Math.max(sample.rxMbps, sample.txMbps) >= limit) return `Вход или выход VPS достиг ${limit} Мбит/с.`
    const observeLoadCpu = capacity && observeCpu && !idle
    if (!observeLoadCpu && sample.cpuPercent >= 80) return 'Загрузка CPU на VPS достигла 80%.'
    if (sample.ramPercent >= 90) return 'Занятая память VPS достигла 90%.'
    if (idle && (sample.allocations || sample.rxMbps + sample.txMbps > 0.1)) return reasons.busy
    return null
}

function readServers(pairs, count) {
    if (!Array.isArray(pairs) || pairs.length !== count) throw new Error(reasons.issuer)
    return pairs.map(([username, credential]) => {
        if (typeof username !== 'string' || !/^\d{10}:[\da-f]{32}$/.test(username)
            || typeof credential !== 'string' || !/^[a-zA-Z0-9+/]{27}=$/.test(credential)) {
            throw new Error(reasons.issuer)
        }
        return { urls: [`turn:${VPS_HOST}:3478?transport=udp`], username, credential }
    })
}

export async function startPrivateTurn({ signal, onSample, onStop, capacity = false, observeCpu = false }) {
    if (observeCpu && !capacity) throw new Error(reasons.observe)
    const source = await readFile(new URL('./vpsPrivate.py', import.meta.url))
    signal.throwIfAborted()
    const flags = capacity ? (observeCpu ? ' --chrome40 --observe-cpu' : ' --chrome40') : ''
    const command = `ulimit -c 0 && exec /usr/bin/python3 -IBu -c 'import sys; exec(sys.stdin.buffer.read(${source.length}))'${flags}`
    const ssh = spawn('ssh.exe', sshArgs(command), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const closed = new Promise(resolve => ssh.once('close', resolve))
    const ready = Promise.withResolvers()
    let watchdog = setTimeout(() => fail(reasons.ssh), 15000)
    let clock
    let pending
    let stopping = false
    let idle = true

    function stop() {
        if (!stopping) {
            stopping = true
            clearTimeout(watchdog)
            signal.removeEventListener('abort', stop)
            ready.reject(new Error(reasons.stopped))
            pending?.reject(new Error(reasons.stopped))
            ssh.stdin.end()
            const deadline = setTimeout(() => ssh.kill(), 2000)
            closed.then(() => clearTimeout(deadline))
        }
        return closed
    }

    function fail(reason) {
        if (stopping) return
        stop()
        onStop(reason)
    }

    function issue(count) {
        const allowed = capacity ? idle && count === 24 : [1, 6, 18, 42].includes(count)
        if (stopping || pending || !allowed) {
            return Promise.reject(new Error(reasons.issuer))
        }
        idle = false
        pending = { count, beforeMs: Date.now(), ...Promise.withResolvers() }
        ssh.stdin.write(count + '\n')
        return pending.promise
    }

    const lines = createInterface({ input: ssh.stdout })
    lines.on('line', line => {
        if (stopping) return
        // Never pass an SSH reply or a parser exception to the report.
        try {
            const message = JSON.parse(line)
            if (message.error) {
                const known = typeof message.error === 'string' && Object.hasOwn(reasons, message.error)
                return fail(known ? reasons[message.error] : reasons.monitor)
            }
            if (message.pairs && pending) {
                const servers = readServers(message.pairs, pending.count)
                if (capacity) {
                    if (!Number.isFinite(message.clockMs)) return fail(reasons.monitor)
                    clock = { beforeMs: pending.beforeMs, remoteMs: message.clockMs, afterMs: Date.now() }
                }
                pending.resolve(servers)
                pending = undefined
                return
            }
            const sample = readSample(message.sample, capacity, clock)
            clearTimeout(watchdog)
            watchdog = setTimeout(() => fail(reasons.monitor), 5000)
            const reason = privateTurnStopReason(sample, idle, capacity, observeCpu && Boolean(clock))
            onSample(sample)
            if (reason) return fail(reason)
            ready.resolve()
        } catch {
            fail(pending ? reasons.issuer : reasons.monitor)
        }
    })
    lines.on('error', () => fail(reasons.ssh))
    ssh.on('error', () => fail(reasons.ssh))
    ssh.stdin.on('error', () => fail(reasons.ssh))
    ssh.once('close', () => fail(reasons.ssh))
    signal.addEventListener('abort', stop, { once: true })
    ssh.stdin.write(source)
    try {
        await ready.promise
        return { issue, stop }
    } catch (error) {
        await stop()
        throw error
    }
}
