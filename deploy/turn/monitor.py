import argparse
import csv
import http.client
import json
import math
import os
import re
import socket
import sqlite3
import subprocess
import time
from collections import deque
from pathlib import Path

STATE = Path('/run/turn-monitor/state.json')
HISTORY = Path('/var/lib/turn-monitor/history.db')
PERIOD = 5
MAX_AGE = 15
RETENTION = 7 * 86400
TOTALS = ('rx_errors', 'tx_errors', 'rx_dropped', 'tx_dropped', 'requests', 'limited',
          'issued', 'renewed', 'rejected', 'would_reject', 'invalid')
GAUGES = ('rx_mbps', 'tx_mbps', 'turn_rx_mbps', 'turn_tx_mbps', 'tls_rx_mbps', 'tls_tx_mbps',
          'cpu_pct', 'link_pct', 'memory_pct', 'allocations')
FLAGS = ('blocked', 'warning', 'burst', 'missing', 'enforce', 'stale')


class AdmissionGate:
    def __init__(self):
        self.warning = False
        self.blocked = True
        self.warm = self.hot = self.cool = 0

    def update(self, load):
        if load is None:
            self.blocked = self.warning = True
            self.warm = self.hot = self.cool = 0
            return

        self.warm = self.warm + 1 if load >= 70 else 0
        self.hot = self.hot + 1 if load >= 80 else 0
        self.cool = self.cool + 1 if load < 60 else 0
        if self.warm >= 3:
            self.warning = True
        if self.hot >= 3:
            self.blocked = True
        if self.cool >= 6:
            self.blocked = self.warning = False


def system_counters(interface):
    fields = (Path('/sys/class/net') / interface / 'statistics')
    counters = {key: int((fields / key).read_text()) for key in
                ('rx_bytes', 'tx_bytes', 'rx_errors', 'tx_errors', 'rx_dropped', 'tx_dropped')}
    with open('/proc/stat') as stats:
        cpu = list(map(int, stats.readline().split()[1:9]))
    counters['ticks'] = sum(cpu)
    counters['idle'] = cpu[3] + cpu[4]
    return counters


def memory_usage():
    values = {}
    with open('/proc/meminfo') as info:
        for line in info:
            name, value, *_ = line.split()
            if name in ('MemAvailable:', 'MemTotal:'):
                values[name] = int(value)
    return 100 * (1 - values['MemAvailable:'] / values['MemTotal:'])


def relay_allocations():
    import pwd

    uid = str(pwd.getpwnam('turnserver').pw_uid)
    ports = set()
    with open('/proc/net/udp') as sockets:
        next(sockets)
        for line in sockets:
            fields = line.split()
            if fields[7] == uid:
                ports.add(int(fields[1].split(':')[1], 16))
    if 3478 not in ports:
        raise ValueError()
    return sum(49152 <= port <= 50175 for port in ports)


def relay_counters():
    result = subprocess.run(['/usr/sbin/nft', '-j', 'list', 'table', 'inet', 'ya_turn_metrics'],
                            timeout=1, check=True, capture_output=True)
    counters = {entry['counter']['name']: entry['counter']['bytes']
                for entry in json.loads(result.stdout)['nftables'] if 'counter' in entry}
    return {'turn_rx_bytes': counters['rx'], 'turn_tx_bytes': counters['tx']}


def proxy_stats(command):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(0.5)
        client.connect('/run/haproxy/turn-stats.sock')
        client.sendall(command + b'\n')
        with client.makefile('r') as response:
            return response.read(131072)


def proxy_counters():
    table = proxy_stats(b'show table issuance_counts')
    if not table.startswith('# table: issuance_counts,'):
        raise ValueError()
    if re.search(r'\bused:0\b', table):
        result = {'requests': 0, 'limited': 0}
    else:
        counts = dict(re.findall(r'\b(http_req_cnt|gpc0)=(\d+)', table))
        result = {'requests': int(counts['http_req_cnt']), 'limited': int(counts['gpc0'])}

    rows = csv.DictReader(proxy_stats(b'show stat').removeprefix('# ').splitlines())
    for row in rows:
        if row['pxname'] == 'turn' and row['svname'] == 'BACKEND':
            return dict(result, tls_rx_bytes=int(row['bin']), tls_tx_bytes=int(row['bout']))
    raise ValueError()


def issuance_metrics():
    client = http.client.HTTPConnection('127.0.0.1', 9080, timeout=0.75)
    try:
        client.request('GET', '/metrics')
        response = client.getresponse()
        if response.status != 200:
            raise ValueError()
        values = json.loads(response.read(4096))
    finally:
        client.close()

    counts = {key: values[key] for key in ('issued', 'renewed', 'rejected', 'invalid')}
    counts['would_reject'] = values['wouldReject']
    if any(type(value) is not int or not 0 <= value < 2**63 for value in counts.values()):
        raise ValueError()
    if type(values['enforce']) is not bool or type(values['stale']) is not bool:
        raise ValueError()
    return counts, values['enforce'], values['stale']


def differences(current, previous):
    result = {name: value - previous[name] for name, value in current.items()}
    if min(result.values()) < 0:
        raise ValueError()
    return result


def load_metrics(counters, elapsed, capacity):
    if not 0 < elapsed < MAX_AGE or not 0 <= counters['idle'] <= counters['ticks']:
        raise ValueError()
    cpu = 100 * (1 - counters['idle'] / counters['ticks'])
    link = 100 * 8 * (counters['rx_bytes'] + counters['tx_bytes']) / (elapsed * capacity * 1e6)
    return {'cpu_pct': cpu, 'link_pct': link}


class Collector:
    def __init__(self):
        self.interface = os.getenv('TURN_INTERFACE', 'eth0')
        self.capacity = float(os.getenv('TURN_CAPACITY_MBPS', '40'))
        if not math.isfinite(self.capacity) or self.capacity <= 0:
            raise ValueError('TURN_CAPACITY_MBPS')
        self.previous = {}

    def sample(self):
        row = {}
        missing = []
        sources = {
            'system': lambda: system_counters(self.interface),
            'ports': relay_counters,
            'proxy': proxy_counters,
            'issuer': issuance_metrics,
            'memory_pct': memory_usage,
            'allocations': relay_allocations,
        }
        for name, read in sources.items():
            previous = self.previous.pop(name, None)
            try:
                values = read()
                if name in ('memory_pct', 'allocations'):
                    row[name] = values
                    continue
                if name == 'issuer':
                    values, row['enforce'], row['stale'] = values
                now = time.monotonic()
                self.previous[name] = now, values
                if previous is None:
                    missing.append(name)
                    continue
                elapsed = now - previous[0]
                delta = differences(values, previous[1])
                if name == 'system':
                    row.update(load_metrics(delta, elapsed, self.capacity))
                for key, value in delta.items():
                    if key.endswith('_bytes'):
                        row[key.removesuffix('_bytes') + '_mbps'] = 8 * value / elapsed / 1e6
                    if key in TOTALS:
                        row[key] = value
            except (OSError, ValueError, TypeError, KeyError, IndexError, StopIteration, ZeroDivisionError,
                    http.client.HTTPException, subprocess.SubprocessError, csv.Error):
                missing.append(name)
        return row, missing


def save_sample(db, timestamp, row):
    columns = ('timestamp', *GAUGES, *TOTALS, *FLAGS)
    with db:
        db.execute('DELETE FROM samples WHERE timestamp < ?', (timestamp - RETENTION,))
        db.execute(f"INSERT INTO samples ({','.join(columns)}) VALUES ({','.join('?' for _ in columns)})",
                   [timestamp, *(row.get(key) for key in columns[1:])])


def show_history(minutes):
    if not 1 <= minutes <= RETENTION // 60:
        raise SystemExit('Интервал от 1 до 10080 минут')
    aggregates = ['count(*) AS samples']
    for key in GAUGES:
        aggregates.extend([f'round(avg({key}),5) AS {key}_avg', f'round(max({key}),5) AS {key}_peak'])
    aggregates.extend(f'sum({key}) AS {key}' for key in TOTALS)
    aggregates.extend(f'max({key}) AS {key}' for key in FLAGS)
    db = sqlite3.connect(f'file:{HISTORY}?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    rows = db.execute(f"""
        SELECT strftime('%Y-%m-%dT%H:%MZ', timestamp, 'unixepoch') AS utc, {','.join(aggregates)}
        FROM samples WHERE timestamp >= ? GROUP BY utc ORDER BY utc
    """, (time.time() - minutes * 60,))
    for row in rows:
        print(json.dumps(dict(row), separators=(',', ':')))


def publish(timestamp, gate):
    state = {'timestamp': timestamp, 'blocked': gate.blocked, 'warning': gate.warning}
    temporary = STATE.with_suffix('.tmp')
    temporary.write_text(json.dumps(state))
    temporary.chmod(0o644)
    temporary.replace(STATE)
    address = os.environ.get('NOTIFY_SOCKET')
    if address:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as client:
            client.sendto(b'WATCHDOG=1', address.replace('@', '\0', 1) if address.startswith('@') else address)


def check_heartbeat():
    try:
        state = json.loads(STATE.read_text())
        if (type(state['blocked']) is bool and type(state['warning']) is bool
                and 0 <= time.time() - state['timestamp'] <= MAX_AGE):
            return
    except (OSError, ValueError, TypeError, KeyError):
        pass
    print('<3>TURN: нет свежих данных монитора')
    raise SystemExit(1)


class Alerts:
    def __init__(self):
        self.window = deque(maxlen=60 // PERIOD)
        self.active = set()

    def update(self, row, missing):
        self.window.append((row.get('requests', 0), row.get('limited', 0)))
        requests = sum(item[0] for item in self.window)
        limited = sum(item[1] for item in self.window)
        row['burst'] = requests >= 120 or limited >= 3
        row['missing'] = bool(missing)
        active = {f'нет метрик {key}' for key in missing}
        if row['warning']:
            active.add('предупреждение по нагрузке или потере данных')
        if row['blocked'] and row['warning']:
            active.add('приём новых соединений ограничен в режиме enforce')
        if row['burst']:
            active.add('всплеск запросов или повторные 429')
        for message in sorted(active - self.active):
            print(f"<4>TURN: {message}, CPU={row.get('cpu_pct')}, канал={row.get('link_pct')}, "
                  f"запросы={requests}, 429={limited}, enforce={row.get('enforce')}")
        for message in sorted(self.active - active):
            print(f'<6>TURN: предупреждение снято ({message})')
        self.active = active


def monitor():
    collector = Collector()
    gate = AdmissionGate()
    alerts = Alerts()
    db = sqlite3.connect(HISTORY, timeout=1)
    db.execute(f"CREATE TABLE IF NOT EXISTS samples (timestamp INTEGER, {','.join((*GAUGES, *TOTALS, *FLAGS))})")
    db.execute('CREATE INDEX IF NOT EXISTS samples_time ON samples(timestamp)')
    publish(int(time.time()), gate)
    start = time.monotonic()
    collector.sample()

    while True:
        time.sleep(max(0, start + PERIOD - time.monotonic()))
        start = time.monotonic()
        timestamp = int(time.time())
        row, missing = collector.sample()
        gate.update(max(row['cpu_pct'], row['link_pct']) if 'cpu_pct' in row else None)
        row.update(blocked=gate.blocked, warning=gate.warning)
        alerts.update(row, missing)
        publish(timestamp, gate)
        save_sample(db, timestamp, row)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    commands = parser.add_mutually_exclusive_group()
    commands.add_argument('--history', type=int, metavar='MINUTES')
    commands.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if args.check:
        check_heartbeat()
    elif args.history is not None:
        show_history(args.history)
    else:
        monitor()
