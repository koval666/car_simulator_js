"""One-shot helper. Receives only batch sizes on stdin over the existing SSH session."""

import http.client
import json
import os
import runpy
import select
import signal
import sqlite3
import subprocess
import sys
import time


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


def traffic_block(monitor, issued_at):
    # The monitor publishes before committing its row. Wait briefly for that commit.
    with sqlite3.connect(f"file:{monitor['HISTORY']}?mode=ro", uri=True, timeout=0.5) as db:
        db.row_factory = sqlite3.Row
        for _ in range(5):
            state = json.loads(monitor['STATE'].read_text())
            rows = db.execute("""
                SELECT timestamp, blocked, missing, enforce, stale, cpu_pct, link_pct
                FROM samples WHERE timestamp >= ? ORDER BY timestamp
            """, (issued_at,)).fetchall()
            if rows and rows[-1]['timestamp'] == state['timestamp']:
                break
            time.sleep(0.05)
        else:
            return False

    if not state['blocked'] or not rows[-1]['blocked']:
        return False
    first = next(i for i, row in enumerate(rows) if row['blocked'])
    if first < 2 or any(row['link_pct'] < 80 for row in rows[first-2:first+1]):
        return False
    return all(not (row['missing'] or row['enforce'] or row['stale']) and row['cpu_pct'] < 80
               for row in rows[first-2:])


def check_access(capacity_monitor=None, issued_at=None):
    metrics = request(9080, 'GET', '/metrics')
    if metrics['public'] is not False:
        raise StopProbe('public')
    if metrics['stale'] is not False:
        raise StopProbe('stale')
    if capacity_monitor and metrics['enforce'] is not False:
        raise StopProbe('observe')
    if metrics['blocked'] is not False and not (
            capacity_monitor and issued_at and metrics['blocked'] is True
            and traffic_block(capacity_monitor, issued_at)):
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


def serve(monitor, interface, capacity):
    capacity_monitor = monitor if capacity else None
    (issued, renewed), _ = check_access(capacity_monitor)
    issued_at = None
    if monitor['relay_allocations']():
        raise StopProbe('busy')
    previous = monitor['system_counters'](interface)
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
        now = time.monotonic()
        delta = monitor['differences'](current, previous)
        elapsed = now - start
        previous, start = current, now
        counts, blocked = check_access(capacity_monitor, issued_at)
        if counts != (issued, renewed):
            raise StopProbe('busy')
        sample = {
            'rxMbps': 8 * delta['rx_bytes'] / elapsed / 1e6,
            'txMbps': 8 * delta['tx_bytes'] / elapsed / 1e6,
            'cpuPercent': 100 * (1 - delta['idle'] / delta['ticks']),
            'ramPercent': monitor['memory_usage'](),
            'allocations': monitor['relay_allocations'](),
            'rxDrops': delta['rx_dropped'], 'txDrops': delta['tx_dropped'],
            'rxErrors': delta['rx_errors'], 'txErrors': delta['tx_errors'],
        }
        if capacity:
            sample.update(clockMs=now * 1000, durationMs=elapsed * 1000, blocked=blocked)
        send(sample=sample)


def main():
    capacity = sys.argv[1:] == ['--chrome40']
    signal.alarm(90 if capacity else 900)
    try:
        monitor = runpy.run_path('/usr/local/lib/ya-turn/monitor.py')
        # Ask the kernel which interface carries this SSH connection. No packets are sent.
        peer = os.environ['SSH_CONNECTION'].split()[0]
        route = subprocess.check_output(['/usr/sbin/ip', '-j', '-4', 'route', 'get', peer], timeout=2)
        serve(monitor, json.loads(route)[0]['dev'], capacity)
    except StopProbe as error:
        send(error=str(error))
    except Exception:
        send(error='monitor')


if __name__ == '__main__':
    main()
