"""One-shot helper. Receives only batch sizes on stdin over the existing SSH session."""

import csv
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
from contextlib import closing, nullcontext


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


def read_load_state(monitor, previous_timestamp):
    # Монитор публикует состояние до фиксации соответствующей строки в SQLite.
    # Контекст самого соединения завершает транзакцию, но оставляет файл открытым.
    with closing(sqlite3.connect(f"file:{monitor['HISTORY']}?mode=ro", uri=True, timeout=0.5)) as db:
        db.row_factory = sqlite3.Row
        for _ in range(5):
            state = json.loads(monitor['STATE'].read_text())
            row = db.execute("""
                SELECT timestamp, blocked, missing, enforce, stale, cpu_pct, rx_mbps, tx_mbps
                FROM samples ORDER BY timestamp DESC LIMIT 1
            """).fetchone()
            if row and row['timestamp'] == state['timestamp']:
                break
            time.sleep(0.05)
        else:
            raise StopProbe('monitor')

    timestamp = state['timestamp']
    if not 0 <= time.time() - timestamp <= monitor['MAX_AGE']:
        raise StopProbe('stale')
    if previous_timestamp is not None and not 0 <= timestamp - previous_timestamp <= monitor['PERIOD'] + 1:
        raise StopProbe('monitor')
    if type(state['blocked']) is not bool or row['blocked'] != state['blocked']:
        raise StopProbe('monitor')
    if any(row[name] != 0 for name in ('missing', 'enforce', 'stale')):
        raise StopProbe('monitor')
    if any(row[name] is None or not math.isfinite(row[name]) or row[name] < 0
           for name in ('cpu_pct', 'rx_mbps', 'tx_mbps')) or row['cpu_pct'] > 100:
        raise StopProbe('monitor')
    return timestamp, state['blocked']


class PrivateAccess:
    def __init__(self, load_monitor):
        self.load_monitor = load_monitor
        self.timestamp = None

    def check(self):
        # Состояние может смениться между чтением /metrics и файла монитора.
        for _ in range(2):
            metrics = request(9080, 'GET', '/metrics')
            if metrics['public'] is not False:
                raise StopProbe('public')
            if metrics['stale'] is not False:
                raise StopProbe('stale')
            blocked = metrics['blocked']
            if self.load_monitor is not None:
                if metrics['enforce'] is not False:
                    raise StopProbe('observe')
                self.timestamp, observed = read_load_state(self.load_monitor, self.timestamp)
                if blocked is not observed:
                    continue
            elif blocked is not False:
                raise StopProbe('blocked')
            counts = metrics.get('issued'), metrics.get('renewed')
            if any(type(value) is not int or value < 0 for value in counts):
                raise StopProbe('monitor')
            return counts, blocked
        raise StopProbe('monitor')


def issue_pair(tls=False):
    payload = request(9081, 'POST', '/turn-credentials')
    server, = payload['iceServers']
    url = ('turns:turn.ya-gonka.teadev.ru:443?transport=tcp' if tls else
           'turn:turn.ya-gonka.teadev.ru:3478?transport=udp')
    if (payload['provider'] != 'coturn' or payload['ttl'] != 3600 or
            not isinstance(server['urls'], list) or url not in server['urls']):
        raise StopProbe('issuer')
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


def coturn_usage(stat):
    if stat is None:
        return None, None
    try:
        stat.seek(0)
        # Имя процесса во втором поле может содержать пробелы и закрывающие скобки.
        fields = stat.read().rpartition(b')')[2].split()
        # Поле 24 /proc/PID/stat — резидентная память в страницах.
        return int(fields[11]) + int(fields[12]), int(fields[21]) * os.sysconf('SC_PAGE_SIZE') / 2**20
    except (OSError, ValueError, IndexError):
        return None, None


def collector_usage():
    with open('/proc/self/statm', 'rb') as stat:
        rss = int(stat.read().split()[1]) * os.sysconf('SC_PAGE_SIZE') / 2**20
    # Исключаем дескриптор самого каталога, открытый на время listdir.
    return {'collectorRssMiB': rss, 'collectorFds': len(os.listdir('/proc/self/fd')) - 1}


def steal_ticks():
    try:
        with open('/proc/stat', 'rb') as stat:
            return int(stat.readline().split()[8])
    except (OSError, ValueError, IndexError):
        return None


UDP_FIELDS = ('InDatagrams', 'OutDatagrams', 'InErrors', 'RcvbufErrors', 'SndbufErrors', 'NoPorts')


def udp_counters():
    try:
        with open('/proc/net/snmp') as stats:
            rows = (line.split()[1:] for line in stats if line.startswith('Udp:'))
            names, values = next(rows), next(rows)
            if len(names) != len(values):
                return None
            counters = dict(zip(names, values))
            return {name: int(counters[name]) for name in UDP_FIELDS}
    except (OSError, StopIteration, ValueError, KeyError):
        return None


def udp_deltas(previous, current):
    if previous is None or current is None:
        return None
    if any(previous[name] < 0 or current[name] < previous[name] for name in UDP_FIELDS):
        return None
    return {name: current[name] - previous[name] for name in UDP_FIELDS}


def cpu_share(previous, current, total_ticks):
    if previous is None or current is None or total_ticks <= 0:
        return None
    elapsed = current - previous
    return 100 * elapsed / total_ticks if 0 <= elapsed <= total_ticks else None


def tls_counters(monitor):
    rows = csv.DictReader(monitor['proxy_stats'](b'show stat').removeprefix('# ').splitlines())
    for row in rows:
        if row['pxname'] == 'turn' and row['svname'] == 'BACKEND':
            return int(row['scur']), dict(tls_rx=int(row['bin']), tls_tx=int(row['bout']), sessions=int(row['stot']))
    raise StopProbe('monitor')


def serve(monitor, interface, capacity, coturn_stat, load_test, tls=False):
    access = PrivateAccess(monitor if load_test else None)
    (issued, renewed), _ = access.check()
    if monitor['relay_allocations']():
        raise StopProbe('busy')
    previous = monitor['system_counters'](interface)
    if tls:
        connections, initial_tls = tls_counters(monitor)
        if connections:
            raise StopProbe('busy')
        previous.update(initial_tls)
    previous_udp = udp_counters()
    previous_steal = steal_ticks()
    previous_coturn, _ = coturn_usage(coturn_stat)
    start = time.monotonic()
    previous_allocations = 0
    batches = 0
    sizes = (1,) if tls else (24,) if capacity else (1, 6, 18, 42)
    max_batches = 1 if capacity or tls else 6
    while True:
        if select.select([sys.stdin], [], [], max(0, start + 1 - time.monotonic()))[0]:
            line = sys.stdin.buffer.readline(8)
            if not line:
                return
            count = int(line)
            if count not in sizes or batches >= max_batches:
                raise StopProbe('issuer')
            counts, blocked_before = access.check()
            if counts != (issued, renewed) or (not batches and monitor['relay_allocations']()):
                raise StopProbe('busy')
            pairs = [issue_pair(tls) for _ in range(count)]
            issued += count
            batches += 1
            counts, blocked_after = access.check()
            if counts != (issued, renewed):
                raise StopProbe('busy')
            send(pairs=pairs, clockMs=time.monotonic() * 1000,
                 blockedBefore=blocked_before, blockedAfter=blocked_after)
            del pairs
            continue

        current = monitor['system_counters'](interface)
        if tls:
            connections, counters = tls_counters(monitor)
            if not batches and (connections or counters != initial_tls):
                raise StopProbe('busy')
            current.update(counters)
        udp = udp_counters()
        steal = steal_ticks()
        coturn, rss = coturn_usage(coturn_stat)
        now = time.monotonic()
        delta = monitor['differences'](current, previous)
        elapsed = now - start
        previous, start = current, now
        counts, blocked = access.check()
        if counts != (issued, renewed):
            raise StopProbe('busy')
        sample = {
            'clockMs': now * 1000, 'durationMs': elapsed * 1000, 'blocked': blocked,
            'udp': udp_deltas(previous_udp, udp),
            'stealPercent': cpu_share(previous_steal, steal, delta['ticks']),
            'coturnCpuPercent': cpu_share(previous_coturn, coturn, delta['ticks']),
            'coturnRssMiB': rss,
            **collector_usage(),
            'rxMbps': 8 * delta['rx_bytes'] / elapsed / 1e6,
            'txMbps': 8 * delta['tx_bytes'] / elapsed / 1e6,
            'cpuPercent': 100 * (1 - delta['idle'] / delta['ticks']),
            'ramPercent': monitor['memory_usage'](),
            'allocations': monitor['relay_allocations'](),
            'rxDrops': delta['rx_dropped'], 'txDrops': delta['tx_dropped'],
            'rxErrors': delta['rx_errors'], 'txErrors': delta['tx_errors'],
        }
        if sample['allocations'] < previous_allocations:
            # Повторяем обход /proc/net/udp для диагностики, не заменяя первый отсчёт.
            sample['allocationRecheck'] = monitor['relay_allocations']()
        previous_allocations = sample['allocations']
        if tls:
            sample.update(tlsConnections=connections, tlsStarted=current['sessions'] - initial_tls['sessions'],
                          tlsRxMbps=8 * delta['tls_rx'] / elapsed / 1e6,
                          tlsTxMbps=8 * delta['tls_tx'] / elapsed / 1e6)
        previous_udp = udp
        previous_steal, previous_coturn = steal, coturn
        send(sample=sample)


def wait_for_release(monitor):
    deadline = time.monotonic() + 650
    changes = []
    while True:
        count = monitor['relay_allocations']()
        if count == 0:
            count = monitor['relay_allocations']()
        if not changes or count != changes[-1]['allocations']:
            changes.append(dict(allocations=count, timestamp=int(time.time()), ramPercent=monitor['memory_usage']()))
        remaining = deadline - time.monotonic()
        if remaining <= 0 or count == 0:
            return changes
        time.sleep(min(5, remaining))


def main():
    capacity = sys.argv[1:] == ['--chrome40']
    tls = sys.argv[1:] == ['--room-tls']
    load_test = capacity or tls or sys.argv[1:] == ['--room-load']
    signal.alarm(90 if capacity or tls else 900)
    try:
        monitor = runpy.run_path('/usr/local/lib/ya-turn/monitor.py')
        if sys.argv[1:] == ['--release']:
            print(json.dumps(wait_for_release(monitor)))
            return
        # Ask the kernel which interface carries this SSH connection. No packets are sent.
        peer = os.environ['SSH_CONNECTION'].split()[0]
        route = subprocess.check_output(['/usr/sbin/ip', '-j', '-4', 'route', 'get', peer], timeout=2)
        with open_coturn_stat() as coturn_stat:
            serve(monitor, json.loads(route)[0]['dev'], capacity, coturn_stat, load_test, tls)
    except StopProbe as error:
        send(error=str(error))
    except Exception:
        send(error='monitor')


if __name__ == '__main__':
    main()
