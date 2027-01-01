"""One-shot helper. Receives only batch sizes on stdin over the existing SSH session."""

import http.client
import json
import math
import os
import runpy
import select
import signal
import sqlite3
import subprocess
import sys
import time
from contextlib import nullcontext


class StopProbe(Exception):
    pass


def request(port, method, path):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=1)
    try:
        client.request(method, path, headers={'Origin': 'https://ya-gonka.teadev.ru'})
        response = client.getresponse()
        if response.status != 200:
            raise StopProbe('issuer')
        return json.loads(response.read(4096))
    finally:
        client.close()


def expected_load_block(monitor, issued_at, observe_cpu):
    if 'BLOCK_MBPS' not in monitor:
        return False

    # Монитор публикует состояние до фиксации соответствующей строки в SQLite.
    with sqlite3.connect(f"file:{monitor['HISTORY']}?mode=ro", uri=True, timeout=0.5) as db:
        db.row_factory = sqlite3.Row
        for _ in range(5):
            state = json.loads(monitor['STATE'].read_text())
            rows = db.execute("""
                SELECT timestamp, blocked, missing, enforce, stale, cpu_pct, rx_mbps, tx_mbps
                FROM samples WHERE timestamp >= ? ORDER BY timestamp
            """, (issued_at,)).fetchall()
            if rows and rows[-1]['timestamp'] == state['timestamp']:
                break
            time.sleep(0.05)
        else:
            return False

    if state['blocked'] is not True or not 0 <= time.time() - state['timestamp'] <= monitor['MAX_AGE']:
        return False

    # До выдачи допуск был открыт. Требуем, чтобы историю после неё можно было
    # воспроизвести по штатным правилам без пропусков и смены режима допуска.
    gate = monitor['AdmissionGate']()
    gate.blocked = False
    previous = None
    for row in rows:
        if any(row[name] != 0 for name in ('missing', 'enforce', 'stale')):
            return False
        gap = row['timestamp'] - (issued_at if previous is None else previous)
        if gap > monitor['PERIOD'] + 1 or (previous is not None and gap <= 0):
            return False
        previous = row['timestamp']
        cpu, rx, tx = row['cpu_pct'], row['rx_mbps'], row['tx_mbps']
        if cpu is None or not 0 <= cpu <= 100:
            return False
        if any(rate is None or not math.isfinite(rate) or rate < 0 for rate in (rx, tx)):
            return False
        if not observe_cpu and cpu >= 80:
            return False
        gate.update(rx, tx, cpu)
        if row['blocked'] != gate.blocked:
            return False
    return gate.blocked


def check_access(capacity_monitor=None, issued_at=None, observe_cpu=False):
    metrics = request(9080, 'GET', '/metrics')
    if metrics['public'] is not False:
        raise StopProbe('public')
    if metrics['stale'] is not False:
        raise StopProbe('stale')
    if capacity_monitor and metrics['enforce'] is not False:
        raise StopProbe('observe')
    if metrics['blocked'] is not False and not (
            capacity_monitor and issued_at and metrics['blocked'] is True
            and expected_load_block(capacity_monitor, issued_at, observe_cpu)):
        raise StopProbe('blocked')
    return (metrics['issued'], metrics['renewed']), metrics['blocked']


def issue_pair():
    payload = request(9081, 'POST', '/turn-credentials')
    server, = payload['iceServers']
    if (payload['provider'] != 'coturn' or payload['ttl'] != 3600 or
            'turn:turn.ya-gonka.teadev.ru:3478?transport=udp' not in server['urls']):
        raise StopProbe('issuer')
    # Keep the renewal token and all other transports on the VPS.
    return [server['username'], server['credential']]


def send(**message):
    print(json.dumps(message, separators=(',', ':'), allow_nan=False), flush=True)


def open_coturn_stat():
    try:
        pid = int(subprocess.check_output(
            ['systemctl', 'show', '--property=MainPID', '--value', 'coturn.service'], timeout=2))
        if pid > 0:
            # Открытый файл не переключится на другой процесс при повторном использовании PID.
            return open(f'/proc/{pid}/stat', 'rb')
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return nullcontext()


def coturn_ticks(stat):
    if stat is None:
        return None
    try:
        stat.seek(0)
        # Имя процесса во втором поле может содержать пробелы и закрывающие скобки.
        fields = stat.read().rpartition(b')')[2].split()
        return int(fields[11]) + int(fields[12])
    except (OSError, ValueError, IndexError):
        return None


def steal_ticks():
    try:
        with open('/proc/stat', 'rb') as stat:
            return int(stat.readline().split()[8])
    except (OSError, ValueError, IndexError):
        return None


def cpu_share(previous, current, total_ticks):
    if previous is None or current is None or total_ticks <= 0:
        return None
    elapsed = current - previous
    return 100 * elapsed / total_ticks if 0 <= elapsed <= total_ticks else None


def serve(monitor, interface, capacity, coturn_stat, observe_cpu):
    capacity_monitor = monitor if capacity else None
    (issued, renewed), _ = check_access(capacity_monitor)
    issued_at = None
    if monitor['relay_allocations']():
        raise StopProbe('busy')
    previous = monitor['system_counters'](interface)
    previous_steal = steal_ticks()
    previous_coturn = coturn_ticks(coturn_stat)
    start = time.monotonic()
    batches = 0
    while True:
        if select.select([sys.stdin], [], [], max(0, start + 1 - time.monotonic()))[0]:
            line = sys.stdin.buffer.readline(8)
            if not line:
                return
            count = int(line)
            sizes = (24,) if capacity else (1, 6, 18, 42)
            if count not in sizes or batches >= (1 if capacity else 6):
                raise StopProbe('issuer')
            if check_access(capacity_monitor)[0] != (issued, renewed) or (not batches and monitor['relay_allocations']()):
                raise StopProbe('busy')
            issued_at = int(time.time())
            pairs = [issue_pair() for _ in range(count)]
            issued += count
            batches += 1
            if check_access(capacity_monitor)[0] != (issued, renewed):
                raise StopProbe('busy')
            send(pairs=pairs, clockMs=time.monotonic() * 1000)
            del pairs
            continue

        current = monitor['system_counters'](interface)
        steal = steal_ticks()
        coturn = coturn_ticks(coturn_stat)
        now = time.monotonic()
        delta = monitor['differences'](current, previous)
        elapsed = now - start
        previous, start = current, now
        counts, blocked = check_access(capacity_monitor, issued_at, observe_cpu)
        if counts != (issued, renewed):
            raise StopProbe('busy')
        sample = {
            'clockMs': now * 1000, 'durationMs': elapsed * 1000, 'blocked': blocked,
            'stealPercent': cpu_share(previous_steal, steal, delta['ticks']),
            'coturnCpuPercent': cpu_share(previous_coturn, coturn, delta['ticks']),
            'rxMbps': 8 * delta['rx_bytes'] / elapsed / 1e6,
            'txMbps': 8 * delta['tx_bytes'] / elapsed / 1e6,
            'cpuPercent': 100 * (1 - delta['idle'] / delta['ticks']),
            'ramPercent': monitor['memory_usage'](),
            'allocations': monitor['relay_allocations'](),
            'rxDrops': delta['rx_dropped'], 'txDrops': delta['tx_dropped'],
            'rxErrors': delta['rx_errors'], 'txErrors': delta['tx_errors'],
        }
        previous_steal, previous_coturn = steal, coturn
        send(sample=sample)


def main():
    observe_cpu = sys.argv[1:] == ['--chrome40', '--observe-cpu']
    capacity = observe_cpu or sys.argv[1:] == ['--chrome40']
    signal.alarm(90 if capacity else 900)
    try:
        monitor = runpy.run_path('/usr/local/lib/ya-turn/monitor.py')
        # Ask the kernel which interface carries this SSH connection. No packets are sent.
        peer = os.environ['SSH_CONNECTION'].split()[0]
        route = subprocess.check_output(['/usr/sbin/ip', '-j', '-4', 'route', 'get', peer], timeout=2)
        with open_coturn_stat() as coturn_stat:
            serve(monitor, json.loads(route)[0]['dev'], capacity, coturn_stat, observe_cpu)
    except StopProbe as error:
        send(error=str(error))
    except Exception:
        send(error='monitor')


if __name__ == '__main__':
    main()
