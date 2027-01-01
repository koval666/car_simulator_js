import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const counters = `
$ErrorActionPreference = 'Stop'
function Read-AdapterCounters($adapter) {
    $data = @(Get-NetAdapterStatistics -Name $adapter.Name)
    if ($data.Count -ne 1) { throw 'statistics' }
    return @{
        guid = [string]$adapter.InterfaceGuid
        index = $adapter.ifIndex
        sent = $data[0].SentBytes
        received = $data[0].ReceivedBytes
    }
}
$vpn = @(Get-NetAdapter -Name 'AmneziaVPN' | Where-Object { $_.Status -eq 'Up' })
$physical = @(Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' })
if ($vpn.Count -ne 1 -or $physical.Count -ne 1) { throw 'adapters' }
@{
    vpn = Read-AdapterCounters $vpn[0]
    physical = Read-AdapterCounters $physical[0]
} | ConvertTo-Json -Compress
`

function validAdapter(adapter) {
    return typeof adapter?.guid === 'string' && adapter.guid.length > 0
        && Number.isSafeInteger(adapter.index) && adapter.index > 0
        && Number.isSafeInteger(adapter.sent) && adapter.sent > 0
        && Number.isSafeInteger(adapter.received) && adapter.received > 0
}

export async function readRouteCounters(signal) {
    try {
        const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', counters], {
            windowsHide: true, timeout: 10000, signal
        })
        const { vpn, physical } = JSON.parse(stdout)
        if (validAdapter(vpn) && validAdapter(physical) && vpn.guid !== physical.guid && vpn.index !== physical.index) {
            return { vpn, physical }
        }
    } catch {
        // Вывод PowerShell и сведения об интерфейсах остаются вне отчёта.
        signal.throwIfAborted()
    }
    return null
}

function difference(before, after) {
    if (before.guid !== after.guid || before.index !== after.index
        || after.sent < before.sent || after.received < before.received) return null
    return { sent: after.sent - before.sent, received: after.received - before.received }
}

export function assessRoute(before, after, room) {
    if (!before || !after || room.relay !== true || room.links !== 1 || room.sessions.length !== 2
        || !Number.isFinite(room.elapsedMs) || room.elapsedMs <= 0) return null
    const vpn = difference(before.vpn, after.vpn)
    const physical = difference(before.physical, after.physical)
    if (!vpn || !physical) return null

    const webrtc = { sent: 0, received: 0 }
    // Оценка за игровое окно без ожидания последних пакетов после остановки отправки.
    for (const { avgSendBps, avgReceiveBps } of room.sessions) {
        if (!Number.isFinite(avgSendBps) || avgSendBps <= 0
            || !Number.isFinite(avgReceiveBps) || avgReceiveBps <= 0) return null
        webrtc.sent += avgSendBps
        webrtc.received += avgReceiveBps
    }
    webrtc.sent = Math.floor(webrtc.sent * room.elapsedMs / 1000)
    webrtc.received = Math.floor(webrtc.received * room.elapsedMs / 1000)
    const direct = ['sent', 'received'].every(key => webrtc[key] > 200000
        && vpn[key] < webrtc[key] * 0.2 && physical[key] >= webrtc[key] * 0.9)
    return { direct, vpn, physical, webrtc }
}
