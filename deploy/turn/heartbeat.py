import http.client
import json
import os
import re
import subprocess
import time
from pathlib import Path
from threading import Thread

STATE = Path('/run/turn-monitor/state.json')
ACK = Path('/var/lib/turn-heartbeat/last-alert')
SERVICES = ('coturn.service', 'haproxy.service', 'turn-credentials.service')
MONITOR = 'turn-monitor.service'
REASONS = ('link', 'cpu', 'requests', 'monitor', 'memory', 'packets')
SIGNALS = ('uptime', 'services', *REASONS)
MAX_AGE = 15
FIRST_LOOKBACK = 90
PENDING = -1
HEALTHCHECKS = 'hc-ping.com'
PING_PATHS = {
    HEALTHCHECKS: r'/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',
    'monisite.ru': r'/hb/[a-zA-Z0-9_-]+',
}


def services_active(names):
    # Системная шина может отклонять UID DynamicUser, поэтому обращаемся к systemd через Varlink.
    try:
        for name in names:
            result = subprocess.run(
                ['/usr/bin/varlinkctl', 'call', '/run/systemd/io.systemd.Manager',
                 'io.systemd.Unit.List', json.dumps({'name': name})],
                capture_output=True, check=True, timeout=2)
            unit = json.loads(result.stdout)
            if unit['context']['ID'] != name or unit['runtime']['ActiveState'] != 'active':
                return False
        return True
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        return False


def monitor_state():
    try:
        state = json.loads(STATE.read_bytes())
        timestamp = state['timestamp']
        last_alert = state['last_alert']
        now = time.time()
        if (type(timestamp) is int and now - MAX_AGE <= timestamp <= now
                and type(last_alert) is int and 0 <= last_alert <= timestamp
                and all(type(state[key]) is bool for key in ('alert', 'warning', 'blocked'))):
            return state
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        pass
    return None


def valid_reasons(state):
    reasons = state.get('reasons')
    starts = state.get('last_alerts')
    return (isinstance(reasons, list) and all(key in REASONS for key in reasons)
            and len(reasons) == len(set(reasons))
            and bool(reasons) == state['alert']
            and (not state['warning'] or any(key in reasons for key in ('link', 'cpu', 'memory', 'monitor')))
            and (state['warning'] or ('link' not in reasons and 'cpu' not in reasons))
            and isinstance(starts, dict) and starts.keys() == set(REASONS)
            and all(type(value) is int and 0 <= value <= state['timestamp']
                    for value in starts.values())
            and all(starts[key] > 0 for key in reasons))


def save_marker(marker, value):
    temporary = marker.with_suffix('.tmp')
    temporary.write_text(str(value))
    temporary.replace(marker)


def prepare_signal(marker, active, last_alert):
    try:
        acknowledged = int(marker.read_text())
    except FileNotFoundError:
        acknowledged = 0 if time.time() - last_alert <= FIRST_LOOKBACK else last_alert
        save_marker(marker, acknowledged)
    except ValueError:
        acknowledged = PENDING

    failed = active or acknowledged == PENDING or last_alert > 0 and last_alert != acknowledged
    if failed:
        save_marker(marker, PENDING)
    # При потере state.json сохраняем подтверждение прошлого эпизода до возвращения метрик.
    return failed, last_alert or max(0, acknowledged)


def check_paths():
    credentials = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'ping-urls'
    urls = credentials.read_text(encoding='ascii').removesuffix('\n').split('\n')
    if len(urls) not in (2, len(SIGNALS)) or len(set(urls)) != len(urls):
        raise ValueError()

    for host, pattern in PING_PATHS.items():
        if host == HEALTHCHECKS and len(urls) != 2:
            continue
        origin = 'https://' + host
        if not all(url.startswith(origin) for url in urls):
            continue
        paths = [url.removeprefix(origin) for url in urls]
        if all(re.fullmatch(pattern, path) for path in paths):
            return host, paths
    raise ValueError()


def ping(host, path):
    client = http.client.HTTPSConnection(host, timeout=5)
    try:
        client.request('POST', path, body=b'')
        response = client.getresponse()
        if host == HEALTHCHECKS:
            return response.status == 200 and response.read(3) == b'OK'
        return 200 <= response.status < 300
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        client.close()


def deliver_signal(host, path, name, active, last_alert):
    if name == 'uptime':
        return ping(host, path)

    marker = ACK if name == 'turn' else ACK.with_name('last-alert-' + name)
    try:
        failed, confirmation = prepare_signal(marker, active, last_alert)
    except OSError:
        if active or name in ('turn', 'monitor'):
            ping(host, path + '/fail')
        return False

    if not ping(host, path + '/fail' if failed else path):
        return False
    if failed:
        try:
            save_marker(marker, confirmation)
        except OSError:
            return False
    return True


def send_batch(host, paths, signals, deadline):
    results = {}

    def send(name):
        results[name] = deliver_signal(host, paths[name], name, *signals[name])

    # Тайм-аут сокета не ограничивает DNS и перебор IP. Оставляем время на сигнал монитора.
    workers = {name: Thread(target=send, args=(name,), daemon=True) for name in signals}
    for worker in workers.values():
        worker.start()
    for worker in workers.values():
        worker.join(max(0, deadline - time.monotonic()))
    return {name for name in signals if not results.get(name)}


def send_combined(host, paths, deadline):
    available = services_active((*SERVICES, MONITOR))
    state = monitor_state()
    failed = not available or not state or state['alert'] or state['warning']
    signals = {'uptime': (False, 0), 'turn': (failed, state['last_alert'] if state else 0)}
    return send_batch(host, dict(zip(signals, paths)), signals, deadline)


def send_separate(host, paths, deadline):
    signals = {'uptime': (False, 0), 'services': (not services_active(SERVICES), 0)}
    monitor_failed = not services_active((MONITOR,))
    last_alert = 0
    state = monitor_state()
    if state and valid_reasons(state):
        for name in REASONS:
            if name != 'monitor':
                signals[name] = (name in state['reasons'], state['last_alerts'][name])
        monitor_failed = monitor_failed or 'monitor' in state['reasons']
        last_alert = state['last_alerts']['monitor']
    else:
        monitor_failed = True

    errors = send_batch(host, paths, signals, deadline - 6)
    monitor = {'monitor': (monitor_failed or bool(errors - {'uptime'}), last_alert)}
    return errors | send_batch(host, paths, monitor, deadline)


def heartbeat():
    deadline = time.monotonic() + 22
    try:
        host, paths = check_paths()
    except (OSError, KeyError, ValueError):
        raise SystemExit('TURN: проверьте настройки внешнего оповещения') from None

    if len(paths) == 2:
        errors = send_combined(host, paths, deadline)
    else:
        errors = send_separate(host, dict(zip(SIGNALS, paths)), deadline)
    if errors:
        raise SystemExit('TURN: ошибка внешнего оповещения (' + ', '.join(sorted(errors)) + ')')


if __name__ == '__main__':
    heartbeat()
