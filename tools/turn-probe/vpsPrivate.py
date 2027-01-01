"""One-shot helper. Receives only batch sizes on stdin over the existing SSH session."""

import http.client
import json
import os
import runpy
import select
import signal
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


def check_access():
    metrics = request(9080, 'GET', '/metrics')
    if metrics['public'] is not False:
        raise StopProbe('public')
    if metrics['stale'] is not False:
        raise StopProbe('stale')
    if metrics['blocked'] is not False:
        raise StopProbe('blocked')
    return metrics['issued'], metrics['renewed']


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


def serve(monitor, interface):
    issued, renewed = check_access()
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
            if count not in (1, 6, 18, 42) or batches >= 6:
                raise StopProbe('issuer')
            if check_access() != (issued, renewed) or (not batches and monitor['relay_allocations']()):
                raise StopProbe('busy')
            pairs = [issue_pair() for _ in range(count)]
            issued += count
            batches += 1
            if check_access() != (issued, renewed):
                raise StopProbe('busy')
            send(pairs=pairs)
            del pairs
            continue

        current = monitor['system_counters'](interface)
        now = time.monotonic()
        delta = monitor['differences'](current, previous)
        elapsed = now - start
        previous, start = current, now
        send(sample={
            'rxMbps': 8 * delta['rx_bytes'] / elapsed / 1e6,
            'txMbps': 8 * delta['tx_bytes'] / elapsed / 1e6,
            'cpuPercent': 100 * (1 - delta['idle'] / delta['ticks']),
            'ramPercent': monitor['memory_usage'](),
            'allocations': monitor['relay_allocations'](),
            'rxDrops': delta['rx_dropped'], 'txDrops': delta['tx_dropped'],
            'rxErrors': delta['rx_errors'], 'txErrors': delta['tx_errors'],
        })
        if check_access() != (issued, renewed):
            raise StopProbe('busy')


def main():
    signal.alarm(900)
    try:
        monitor = runpy.run_path('/usr/local/lib/ya-turn/monitor.py')
        # Ask the kernel which interface carries this SSH connection. No packets are sent.
        peer = os.environ['SSH_CONNECTION'].split()[0]
        route = subprocess.check_output(['/usr/sbin/ip', '-j', '-4', 'route', 'get', peer], timeout=2)
        serve(monitor, json.loads(route)[0]['dev'])
    except StopProbe as error:
        send(error=str(error))
    except Exception:
        send(error='monitor')


if __name__ == '__main__':
    main()
