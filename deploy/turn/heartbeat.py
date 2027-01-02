import http.client
import json
import os
import re
import subprocess
import time
from pathlib import Path

STATE = Path('/run/turn-monitor/state.json')
ACK = Path('/var/lib/turn-heartbeat/last-alert')
SERVICES = ('coturn.service', 'haproxy.service', 'turn-credentials.service', 'turn-monitor.service')
MAX_AGE = 15
FIRST_LOOKBACK = 90
PENDING = -1


def services_active():
    try:
        result = subprocess.run(['/usr/bin/systemctl', 'is-active', *SERVICES],
                                capture_output=True, timeout=3)
        return result.returncode == 0 and result.stdout.splitlines() == [b'active'] * len(SERVICES)
    except (OSError, subprocess.SubprocessError):
        return False


def monitor_status():
    try:
        state = json.loads(STATE.read_bytes())
        timestamp = state['timestamp']
        last_alert = state['last_alert']
        if (type(timestamp) is int and 0 <= time.time() - timestamp <= MAX_AGE
                and type(last_alert) is int and 0 <= last_alert <= timestamp
                and all(type(state[key]) is bool for key in ('alert', 'warning', 'blocked'))):
            return state['alert'] or state['warning'], last_alert
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return True, 0


def save_marker(value):
    temporary = ACK.with_suffix('.tmp')
    temporary.write_text(str(value))
    temporary.replace(ACK)


def prepare_signal():
    available = services_active()
    alert, last_alert = monitor_status()
    try:
        acknowledged = int(ACK.read_text())
    except FileNotFoundError:
        acknowledged = 0 if time.time() - last_alert <= FIRST_LOOKBACK else last_alert
        save_marker(acknowledged)
    except ValueError:
        acknowledged = PENDING

    failed = (not available or alert or acknowledged == PENDING
              or last_alert > 0 and last_alert != acknowledged)
    if failed:
        save_marker(PENDING)
    return failed, last_alert


def check_paths():
    credentials = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'ping-urls'
    urls = credentials.read_text(encoding='ascii').splitlines()
    pattern = r'https://hc-ping\.com/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})'
    if len(urls) != 2 or urls[0] == urls[1] or not all(re.fullmatch(pattern, url) for url in urls):
        raise ValueError()
    return [url.removeprefix('https://hc-ping.com') for url in urls]


def ping(path):
    client = http.client.HTTPSConnection('hc-ping.com', timeout=5)
    try:
        client.request('POST', path, body=b'')
        response = client.getresponse()
        return response.status == 200 and response.read(3) == b'OK'
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        client.close()


def heartbeat():
    try:
        uptime, turn = check_paths()
    except (OSError, KeyError, ValueError):
        raise SystemExit('TURN: проверьте настройки внешнего оповещения') from None

    try:
        failed, last_alert = prepare_signal()
    except OSError:
        failed, last_alert = True, None

    online = ping(uptime)
    delivered = ping(turn + '/fail' if failed else turn)
    if failed and delivered and last_alert is not None:
        save_marker(last_alert)
    if not online or not delivered or last_alert is None:
        raise SystemExit('TURN: ошибка внешнего оповещения')


if __name__ == '__main__':
    heartbeat()
