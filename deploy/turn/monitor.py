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
BLOCK_MBPS = 35
BLOCK_CPU_PCT = 90
RESUME_MBPS = 30
RESUME_CPU_PCT = 80
WARNING_SECONDS = 15
WARN_MEMORY_PCT = 70
BLOCK_MEMORY_PCT = 80
RESUME_MEMORY_PCT = 65
MEMORY_WARNING_SECONDS = 30
MEMORY_BLOCK_SECONDS = 15
RECOVERY_SECONDS = 30
MAX_AGE = 15
RETENTION = 7 * 86400
PACKET_COUNTERS = ('rx_errors', 'tx_errors', 'rx_dropped', 'tx_dropped')
TOTALS = (*PACKET_COUNTERS, 'requests', 'limited',
          'issued', 'renewed', 'rejected', 'would_reject', 'invalid')
GAUGES = ('rx_mbps', 'tx_mbps', 'turn_rx_mbps', 'turn_tx_mbps', 'tls_rx_mbps', 'tls_tx_mbps',
          'cpu_pct', 'link_pct', 'memory_pct', 'allocations')
FLAGS = ('blocked', 'warning', 'burst', 'missing', 'enforce', 'stale')
ALERT_REASONS = ('link', 'cpu', 'requests', 'monitor', 'memory', 'packets')


def load_pressure(rx_mbps, tx_mbps, cpu_pct):
    if (not all(type(value) in (int, float) and math.isfinite(value) and value >= 0
                for value in (rx_mbps, tx_mbps, cpu_pct)) or cpu_pct > 100):
        return None

    warm = set()
    critical = set()
    for reason, value, resume, block in (
            ('link', max(rx_mbps, tx_mbps), RESUME_MBPS, BLOCK_MBPS),
            ('cpu', cpu_pct, RESUME_CPU_PCT, BLOCK_CPU_PCT)):
        if value > resume:
            warm.add(reason)
        if value >= block:
            critical.add(reason)
    return warm, critical


class LoadGate:
    def __init__(self):
        self.warning = False
        self.blocked = True
        self.warm = self.cool = 0

    def update(self, rx_mbps, tx_mbps, cpu_pct):
        pressure = load_pressure(rx_mbps, tx_mbps, cpu_pct)
        if pressure is None:
            self.blocked = self.warning = True
            self.warm = self.cool = 0
            return

        warm, critical = pressure
        if not warm:
            self.warm = 0
            self.cool += PERIOD
            if self.cool >= RECOVERY_SECONDS:
                self.blocked = self.warning = False
            return

        self.cool = 0
        self.warm += PERIOD
        if critical:
            self.blocked = self.warning = True
        elif self.warm >= WARNING_SECONDS:
            self.warning = True


class MemoryGate:
    def __init__(self):
        self.warning = False
        self.blocked = True
        self.unavailable = False
        self.warm = self.critical = self.cool = 0

    def update(self, memory_pct):
        if type(memory_pct) not in (int, float) or not 0 <= memory_pct <= 100:
            self.unavailable = self.blocked = True
            self.warm = self.critical = self.cool = 0
            return

        self.warm = self.warm + PERIOD if memory_pct >= WARN_MEMORY_PCT else 0
        self.critical = self.critical + PERIOD if memory_pct >= BLOCK_MEMORY_PCT else 0
        self.cool = self.cool + PERIOD if memory_pct <= RESUME_MEMORY_PCT else 0
        if self.cool >= RECOVERY_SECONDS:
            self.unavailable = self.blocked = self.warning = False
        elif self.critical >= MEMORY_BLOCK_SECONDS:
            self.blocked = self.warning = True
        elif self.warm >= MEMORY_WARNING_SECONDS:
            self.warning = True


class AdmissionGate:
    def __init__(self):
        self.load = LoadGate()
        self.memory = MemoryGate()

    @property
    def blocked(self):
        return self.load.blocked or self.memory.blocked

    @property
    def warning(self):
        return self.load.warning or self.memory.warning or self.memory.unavailable

    def update(self, row):
        self.load.update(row.get('rx_mbps'), row.get('tx_mbps'), row.get('cpu_pct'))
        self.memory.update(row.get('memory_pct'))
        row.update(blocked=self.blocked, warning=self.warning, load_warning=self.load.warning,
                   memory_warning=self.memory.warning, memory_unavailable=self.memory.unavailable)


def system_counters(interface):
    fields = (Path('/sys/class/net') / interface / 'statistics')
    counters = {key: int((fields / key).read_text()) for key in
                ('rx_bytes', 'tx_bytes', *PACKET_COUNTERS)}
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
    total, available = values['MemTotal:'], values['MemAvailable:']
    if not 0 <= available <= total or total == 0:
        raise ValueError('MemAvailable/MemTotal')
    return 100 * (total - available) / total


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
    if (not PERIOD <= elapsed <= PERIOD + 1 or counters['ticks'] <= 0
            or not 0 <= counters['idle'] <= counters['ticks']):
        raise ValueError()
    cpu = 100 * (counters['ticks'] - counters['idle']) / counters['ticks']
    link = 100 * 8 * max(counters['rx_bytes'], counters['tx_bytes']) / (elapsed * capacity * 1e6)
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
            finally:
                if name == 'system':
                    # Отсчитываем полные пять секунд после чтения, даже при разбросе времени сбора.
                    self.next_sample_at = time.monotonic() + PERIOD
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


def publish(timestamp, gate, alerts):
    state = {'timestamp': timestamp, 'blocked': gate.blocked, 'warning': gate.warning,
             'alert': bool(alerts.active), 'last_alert': alerts.last_alert,
             'reasons': sorted(alerts.reasons), 'last_alerts': alerts.last_alerts}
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


class SustainedAlert:
    def __init__(self, delay):
        self.delay = delay
        self.active = False
        self.elapsed = 0

    def update(self, high, recovered):
        # Пропуск или промежуточное значение прерывает серию в обе стороны.
        consecutive = recovered if self.active else high
        self.elapsed = self.elapsed + PERIOD if consecutive else 0
        if self.elapsed >= (RECOVERY_SECONDS if self.active else self.delay):
            self.active = not self.active
            self.elapsed = 0
        return self.active


class LoadAlerts:
    def __init__(self):
        self.warm = deque(maxlen=WARNING_SECONDS // PERIOD)
        self.cool = {}
        self.active = set()

    def update(self, row):
        pressure = load_pressure(row.get('rx_mbps'), row.get('tx_mbps'), row.get('cpu_pct'))
        if pressure is None:
            self.warm.clear()
            self.cool = dict.fromkeys(self.active, 0)
            return {'monitor', *self.active}

        warm, critical = pressure
        self.warm.append(warm)
        # Даже краткое превышение прерывает восстановление общего допуска.
        self.cool = {reason: age + PERIOD for reason, age in self.cool.items()
                     if age + PERIOD < RECOVERY_SECONDS}
        self.cool.update(dict.fromkeys(warm, 0))
        if not row['load_warning']:
            self.active.clear()
            return set()

        if len(self.warm) == self.warm.maxlen and all(self.warm):
            sustained = set.intersection(*self.warm)
            # Канал и CPU могут чередоваться на протяжении всего окна допуска.
            if not sustained and not self.active and not critical:
                sustained = set.union(*self.warm)
            self.active.update(sustained)
        self.active.update(critical)

        # Первая потеря системных метрик сама вызывает предупреждение допуска.
        if not self.active:
            return {'monitor'}

        # Если все подтверждённые причины сняты, остаётся только та нагрузка,
        # которая задержала восстановление допуска.
        self.active.intersection_update(self.cool)
        if not self.active:
            self.active.update(self.cool)
        return self.active.copy()


class Alerts:
    def __init__(self):
        self.window = deque(maxlen=60 // PERIOD)
        self.load = LoadAlerts()
        self.packets = SustainedAlert(3 * PERIOD)
        self.reasons = set()
        self.last_alerts = dict.fromkeys(ALERT_REASONS, 0)
        self.active = set()
        self.last_alert = 0

    def update(self, row, missing, timestamp):
        self.window.append((row.get('requests', 0), row.get('limited', 0)))
        requests = sum(item[0] for item in self.window)
        limited = sum(item[1] for item in self.window)
        row['burst'] = requests >= 600 or limited >= 3
        row['missing'] = bool(missing)
        reasons = self.load.update(row)
        active = {f'нет метрик {key}' for key in missing}
        if missing or row.get('stale') or row['memory_unavailable']:
            reasons.add('monitor')
        if row['warning']:
            active.add('предупреждение по нагрузке или потере данных')
        if row['blocked'] and row['warning']:
            active.add('монитор рекомендует приостановить новые выдачи TURN')
        if row['burst']:
            reasons.add('requests')
            active.add('всплеск запросов или повторные 429')
        if row.get('stale'):
            active.add('служба выдачи не видит свежего состояния монитора')

        if row['memory_warning']:
            reasons.add('memory')
            active.add('устойчиво высокая загрузка памяти')

        packets = [row.get(key) for key in PACKET_COUNTERS]
        complete = None not in packets
        if self.packets.update(complete and any(packets), complete and not any(packets)):
            reasons.add('packets')
            active.add('повторные ошибки или потери пакетов интерфейса')

        for reason in reasons - self.reasons:
            self.last_alerts[reason] = timestamp
        self.reasons = reasons
        if active and not self.active:
            self.last_alert = timestamp

        for message in sorted(active - self.active):
            print(f"<4>TURN: {message}, CPU={row.get('cpu_pct')}%, RAM={row.get('memory_pct')}%, "
                  f"RX={row.get('rx_mbps')} Мбит/с, TX={row.get('tx_mbps')} Мбит/с, "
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
    publish(int(time.time()), gate, alerts)
    collector.sample()

    while True:
        time.sleep(max(0, collector.next_sample_at - time.monotonic()))
        timestamp = int(time.time())
        row, missing = collector.sample()
        gate.update(row)
        alerts.update(row, missing, timestamp)
        publish(timestamp, gate, alerts)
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
