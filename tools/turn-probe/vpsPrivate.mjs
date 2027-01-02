import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { sshArgs, VPS_HOST } from './vpsChannel.mjs'

const reasons = {
    busy: 'На VPS есть посторонняя нагрузка или параллельная выдача TURN.',
    public: 'Публичная выдача TURN открыта.',
    stale: 'Нет свежего состояния допуска TURN.',
    blocked: 'Монитор VPS заблокировал допуск TURN.',
    observe: 'Для закрытого нагрузочного замера нужен режим observe.',
    issuer: 'Не удалось получить закрытые реквизиты TURN.',
    monitor: 'Сборщик VPS сообщил об ошибке получения показаний.',
    ssh: 'Прервано подключение к VPS. Проверьте SSH и ключ хоста.',
    stopped: 'Закрытый замер TURN остановлен.'
}

const sampleFields = [
    'rxMbps', 'txMbps', 'cpuPercent', 'ramPercent', 'allocations', 'rxDrops', 'txDrops', 'rxErrors', 'txErrors'
]

export const udpFields = ['InDatagrams', 'OutDatagrams', 'InErrors', 'RcvbufErrors', 'SndbufErrors', 'NoPorts']

function readUdpDeltas(data) {
    if (data == null) return null
    const deltas = {}
    for (const field of udpFields) {
        if (!Number.isSafeInteger(data[field]) || data[field] < 0) throw new Error(reasons.monitor)
        deltas[field] = data[field]
    }
    return deltas
}

function readSample(data, clock, tls) {
    const sample = { timestampMs: Date.now(), udp: readUdpDeltas(data.udp) }
    for (const name of sampleFields) {
        if (!Number.isFinite(data[name]) || data[name] < 0) throw new Error(reasons.monitor)
        sample[name] = data[name]
    }
    if (!Number.isFinite(data.clockMs) || !(data.durationMs > 0) || !Number.isFinite(data.durationMs)
        || typeof data.blocked !== 'boolean') throw new Error(reasons.monitor)
    for (const name of ['coturnCpuPercent', 'stealPercent']) {
        const value = data[name]
        if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100)) throw new Error(reasons.monitor)
        sample[name] = value
    }
    const rss = data.coturnRssMiB
    if (rss !== null && (!Number.isFinite(rss) || rss < 0)) throw new Error(reasons.monitor)
    sample.coturnRssMiB = rss
    if (!Number.isFinite(data.collectorRssMiB) || data.collectorRssMiB < 0
        || !Number.isSafeInteger(data.collectorFds) || data.collectorFds < 0) throw new Error(reasons.monitor)
    sample.collectorRssMiB = data.collectorRssMiB
    sample.collectorFds = data.collectorFds
    if (data.allocationRecheck !== undefined) {
        if (!Number.isSafeInteger(data.allocationRecheck) || data.allocationRecheck < 0) throw new Error(reasons.monitor)
        sample.allocationRecheck = data.allocationRecheck
    }
    if (tls) {
        for (const name of ['tlsConnections', 'tlsStarted']) {
            if (!Number.isSafeInteger(data[name]) || data[name] < 0) throw new Error(reasons.monitor)
            sample[name] = data[name]
        }
        for (const name of ['tlsRxMbps', 'tlsTxMbps']) {
            if (!Number.isFinite(data[name]) || data[name] < 0) throw new Error(reasons.monitor)
            sample[name] = data[name]
        }
    }
    sample.durationMs = data.durationMs
    sample.blocked = data.blocked
    if (clock) {
        // Монотонная метка VPS взята между запросом и ответом. Границы на часах ПК
        // учитывают задержку выдачи даже при рассинхронизации часов двух машин.
        const elapsedMs = data.clockMs - clock.remoteMs
        sample.earliestStartMs = clock.beforeMs + elapsedMs - data.durationMs
        sample.latestEndMs = clock.afterMs + elapsedMs
    }
    return sample
}

export function privateTurnStopReason(sample, idle = false, capacity = false, observeLoad = false) {
    if (idle || !observeLoad) {
        const limit = capacity ? 48 : 35
        if (Math.max(sample.rxMbps, sample.txMbps) >= limit) return `Вход или выход VPS достиг ${limit} Мбит/с.`
        if (sample.cpuPercent >= 80) return 'Загрузка CPU на VPS достигла 80%.'
    }
    if (sample.ramPercent >= 90) return 'Занятая память VPS достигла 90%.'
    if (idle && (sample.allocations || sample.rxMbps + sample.txMbps > 0.1)) return reasons.busy
    return null
}

function readServers(pairs, count, tls) {
    const url = tls ? 'turns:turn.ya-gonka.teadev.ru:443?transport=tcp' : `turn:${VPS_HOST}:3478?transport=udp`
    if (!Array.isArray(pairs) || pairs.length !== count) throw new Error(reasons.issuer)
    return pairs.map(([username, credential]) => {
        if (typeof username !== 'string' || !/^\d{10}:[\da-f]{32}$/.test(username)
            || typeof credential !== 'string' || !/^[a-zA-Z0-9+/]{27}=$/.test(credential)) {
            throw new Error(reasons.issuer)
        }
        return { urls: [url], username, credential }
    })
}

export async function waitForTurnRelease(signal) {
    const source = await readFile(new URL('./vpsPrivate.py', import.meta.url))
    const stdout = await new Promise((resolve, reject) => {
        const options = { windowsHide: true, timeout: 665_000, signal }
        const ssh = execFile('ssh.exe', sshArgs('python3 -IB - --release'), options, (error, output) => {
            if (error) reject(error)
            else resolve(output)
        })
        ssh.stdin.on('error', reject)
        ssh.stdin.end(source)
    })
    const changes = JSON.parse(stdout)
    if (!Array.isArray(changes) || !changes.length) throw new Error(reasons.monitor)
    return changes
}

export async function startPrivateTurn({ signal, onSample, onStop, onIssue,
    capacity = false, loadTest = capacity, observeLoad = capacity, tls = false }) {
    if (tls && (capacity || !loadTest || !observeLoad)) throw new Error(reasons.observe)
    if (!loadTest && (capacity || observeLoad)) throw new Error(reasons.observe)
    const source = await readFile(new URL('./vpsPrivate.py', import.meta.url))
    signal.throwIfAborted()
    const flags = tls ? ' --room-tls' : capacity ? ' --chrome40' : loadTest ? ' --room-load' : ''
    const command = `ulimit -c 0 && exec /usr/bin/python3 -IBu -c 'import sys; exec(sys.stdin.buffer.read(${source.length}))'${flags}`
    const ssh = spawn('ssh.exe', sshArgs(command), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const closed = new Promise(resolve => ssh.once('close', resolve))
    const ready = Promise.withResolvers()
    let watchdog = setTimeout(() => fail('За 15 с не получены первые показания VPS.'), 15000)
    let clock
    let pending
    let stopping = false
    let idle = true
    const issuedUsernames = new Set()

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
        const allowed = capacity || tls ? idle && count === (tls ? 1 : 24) : [1, 6, 18, 42].includes(count)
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
        let message
        try {
            message = JSON.parse(line)
        } catch {
            return fail('Не удалось разобрать JSON от сборщика VPS.')
        }
        try {
            if (message.error) {
                const known = typeof message.error === 'string' && Object.hasOwn(reasons, message.error)
                return fail(known ? reasons[message.error] : 'Сборщик VPS вернул неизвестный код ошибки.')
            }
            if (message.pairs && pending) {
                const servers = readServers(message.pairs, pending.count, tls)
                for (const { username } of servers) {
                    if (issuedUsernames.has(username)) return fail(reasons.issuer)
                    issuedUsernames.add(username)
                }
                if (!Number.isFinite(message.clockMs)) return fail('Некорректная метка времени при выдаче TURN.')
                const { blockedBefore, blockedAfter } = message
                if (typeof blockedBefore !== 'boolean' || typeof blockedAfter !== 'boolean') return fail(reasons.monitor)
                clock = { beforeMs: pending.beforeMs, remoteMs: message.clockMs, afterMs: Date.now() }
                onIssue?.({ count: pending.count, blockedBefore, blockedAfter })
                pending.resolve(servers)
                pending = undefined
                return
            }
            const sample = readSample(message.sample, clock, tls)
            clearTimeout(watchdog)
            const receivedAt = performance.now()
            watchdog = setTimeout(() => {
                const ageMs = Math.round(performance.now() - receivedAt)
                fail(`Истекло время ожидания показаний VPS. Последний отсчёт получен ${ageMs} мс назад.`)
            }, 5000)
            const reason = privateTurnStopReason(sample, idle, capacity, observeLoad && Boolean(clock))
            onSample(sample)
            if (reason) return fail(reason)
            ready.resolve()
        } catch {
            fail(pending ? reasons.issuer : 'Не удалось обработать показания VPS.')
        }
    })
    lines.on('error', () => fail(reasons.ssh))
    ssh.on('error', () => fail(reasons.ssh))
    ssh.stdin.on('error', () => fail(reasons.ssh))
    ssh.once('close', code => {
        fail(Number.isInteger(code) ? `SSH завершился с кодом ${code}.` : 'SSH завершился без кода выхода.')
    })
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
