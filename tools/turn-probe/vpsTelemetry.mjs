import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { sshArgs, VPS_HOST } from './vpsChannel.mjs'

const run = promisify(execFile)
const pingScript = `
$ErrorActionPreference = 'Stop'
$ping = [System.Net.NetworkInformation.Ping]::new()
$hostAddress = [System.Net.IPAddress]::Parse('${VPS_HOST}')
try {
    while ($null -ne [Console]::ReadLine()) {
        $rtt = -1
        try {
            $reply = $ping.Send($hostAddress, 950)
            if ($reply.Status -eq [System.Net.NetworkInformation.IPStatus]::Success) {
                $rtt = $reply.RoundtripTime
            }
        } catch {}
        [Console]::WriteLine($rtt.ToString([System.Globalization.CultureInfo]::InvariantCulture))
    }
} finally {
    $ping.Dispose()
}
`

function startPings(signal, startedMs, samples, warnings) {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', pingScript], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    })
    const lines = createInterface({ input: child.stdout })
    let pending
    let stopping = false
    const timer = setInterval(sendPing, 500)
    const closed = new Promise(resolve => child.once('close', () => {
        clearInterval(timer)
        signal.removeEventListener('abort', stop)
        if (pending) samples.push(pending)
        if (!stopping) warnings.push('Измерение RTT прервалось.')
        resolve()
    }))

    function sendPing() {
        if (pending) {
            if (Date.now() - startedMs - pending.elapsedMs > 4000) child.kill()
            return
        }

        pending = { elapsedMs: Date.now() - startedMs, rttMs: null }
        child.stdin.write('\n')
    }

    function stop() {
        if (!stopping) {
            stopping = true
            clearInterval(timer)
            child.stdin.end()
            const deadline = setTimeout(() => child.kill(), 1500)
            closed.then(() => clearTimeout(deadline))
        }
        return closed
    }

    lines.on('line', line => {
        if (!pending || !/^(?:-1|\d+)$/.test(line)) return
        if (line !== '-1') pending.rttMs = Number(line)
        samples.push(pending)
        pending = null
    })
    child.on('error', stop)
    child.stdin.on('error', () => child.kill())
    signal.addEventListener('abort', stop, { once: true })
    sendPing()
    return stop
}

function summarizeRtt(samples, start, end) {
    const window = samples.filter(({ elapsedMs }) => elapsedMs >= start && elapsedMs < end)
    const values = window.map(row => row.rttMs).filter(Number.isFinite).sort((a, b) => a - b)
    const received = values.length
    const mid = Math.floor(received / 2)
    const median = received ? (values[mid] + values[Math.floor((received - 1) / 2)]) / 2 : null
    return {
        sent: window.length, received,
        medianMs: median,
        p95Ms: values[Math.ceil(received * 0.95) - 1] ?? null
    }
}

const fields = ['cpu_pct', 'link_pct', 'rx_mbps', 'tx_mbps', 'rx_errors', 'tx_errors',
    'rx_dropped', 'tx_dropped', 'missing', 'stale']

const historyScript = `
import json, sqlite3, sys, time
db = sqlite3.connect('file:/var/lib/turn-monitor/history.db?mode=ro', uri=True)
rows = db.execute('SELECT timestamp, ${fields.join(', ')} FROM samples WHERE timestamp >= ? ORDER BY timestamp',
                  (time.time() - int(sys.argv[1]),)).fetchall()
print(json.dumps([time.time_ns() // 1000000, rows]))
`

async function readMonitor(signal, startedMs, endedMs, warnings, includeNextSample) {
    const seconds = Math.ceil((Date.now() - startedMs) / 1000) + 15
    const request = run('ssh.exe', sshArgs(`python3 -IB - ${seconds}`), {
        windowsHide: true, timeout: 12000, signal
    })
    request.child.stdin.on('error', () => request.child.kill())
    request.child.stdin.end(historyScript)
    let receivedMs
    request.child.stdout.once('data', () => { receivedMs = Date.now() })
    const { stdout } = await request
    const [serverMs, history] = JSON.parse(stdout)
    if (!Number.isSafeInteger(serverMs) || !Array.isArray(history)) throw new Error()

    const offset = serverMs - receivedMs
    const rows = []
    let incomplete = false
    let previousMs = startedMs
    for (const [timestamp, ...values] of history) {
        if (!Number.isSafeInteger(timestamp) || values.length !== fields.length) throw new Error()
        const localMs = timestamp * 1000 - offset
        if (localMs < startedMs) continue
        if (localMs > endedMs && (!includeNextSample || localMs - endedMs > 6500)) break

        const row = { elapsedMs: localMs - startedMs, utc: new Date(timestamp * 1000).toISOString() }
        fields.forEach((name, index) => {
            row[name] = Number.isFinite(values[index]) ? values[index] : null
        })
        if (localMs - previousMs > 6500 || row.missing || row.stale || values.some(v => !Number.isFinite(v))) {
            incomplete = true
        }
        rows.push(row)
        previousMs = localMs
        if (localMs > endedMs) break
    }

    if (includeNextSample && previousMs <= endedMs) {
        warnings.push('Нет отсчёта монитора VPS за первые 6,5 с после окончания нагрузки.')
    }
    if (!rows.length) warnings.push('За время замера нет отсчётов монитора VPS.')
    else if (incomplete || endedMs - previousMs > 6500) warnings.push('Данные монитора VPS неполны или устарели.')
    return {
        startedUtc: new Date(startedMs + offset).toISOString(),
        endedUtc: new Date(endedMs + offset).toISOString(),
        rows
    }
}

export async function startTelemetry({ signal }) {
    const startedMs = Date.now()
    const samples = []
    const warnings = []
    const stop = signal.aborted ? null : startPings(signal, startedMs, samples, warnings)
    await wait(7000, undefined, { signal }).catch(() => {})

    function rttSince(start, end = Date.now()) {
        return summarizeRtt(samples, start - startedMs, end - startedMs)
    }

    const baseline = rttSince(startedMs)
    if (!baseline.received) warnings.push('Нет ответов ICMP до нагрузки. Рост RTT определить нельзя.')

    async function finish({ includeNextSample = false } = {}) {
        const endedMs = Date.now()
        await stop?.()
        let monitor = null
        try {
            signal.throwIfAborted()
            if (includeNextSample) await wait(6000, undefined, { signal })
            monitor = await readMonitor(signal, startedMs, endedMs, warnings, includeNextSample)
        } catch {
            warnings.push(signal.aborted ? 'Сбор истории VPS отменён.' : 'Не удалось прочитать историю монитора VPS.')
        }
        return { samples, monitor, warnings }
    }

    return { startedMs, baseline, rttSince, finish }
}
