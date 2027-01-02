import base64
import hmac
import json
import os
import re
import secrets
import select
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HOST = 'turn.ya-gonka.teadev.ru'
TTL = 3600
RENEWAL_WINDOW = 300
STATE = Path('/run/turn-monitor/state.json')
MODE = os.environ.get('TURN_ADMISSION', 'observe')
PUBLIC = os.environ.get('TURN_PUBLIC') == '1'
if MODE not in ('observe', 'enforce'):
    raise ValueError('Некорректный режим допуска TURN')

SECRET = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'secret').read_bytes().strip()
if len(SECRET) != 64:
    raise ValueError('Некорректный секрет TURN')
RENEWAL_KEY = hmac.digest(SECRET, b'ya-turn:renewal:v1', 'sha256')
COUNTS = dict(issued=0, renewed=0, rejected=0, invalid=0, wouldReject=0)


def read_admission():
    try:
        state = json.loads(STATE.read_bytes())
        if (isinstance(state, dict) and type(state.get('timestamp')) in (int, float)
                and 0 <= time.time() - state['timestamp'] <= 15
                and isinstance(state.get('blocked'), bool)):
            return state['blocked'], False
    except (OSError, ValueError, OverflowError, RecursionError):
        pass
    return True, True


def renewal_token(username):
    signature = hmac.digest(RENEWAL_KEY, username.encode(), 'sha256').hex()
    return f'{username}:{signature}'


def issue_credentials(now, expires, nonce):
    username = f'{expires}:{nonce}'
    password = hmac.digest(SECRET, username.encode(), 'sha1')
    return {
        'provider': 'coturn',
        'ttl': expires - now,
        'renewalToken': renewal_token(username),
        'expiresAt': datetime.fromtimestamp(expires, timezone.utc).isoformat().replace('+00:00', 'Z'),
        'iceServers': [{
            'urls': [
                f'turn:{HOST}:3478?transport=udp',
                f'turn:{HOST}:3478?transport=tcp',
                f'turns:{HOST}:443?transport=tcp',
            ],
            'username': username,
            'credential': base64.b64encode(password).decode(),
        }],
    }


def renew_credentials(token, now):
    if not re.fullmatch(rb'[0-9]{10}:[0-9a-f]{32}:[0-9a-f]{64}', token):
        return None
    username = token.decode().rsplit(':', 1)[0]
    expires = int(username.split(':')[0])
    if not 0 < expires - now <= RENEWAL_WINDOW:
        return None
    if not hmac.compare_digest(renewal_token(username).encode(), token):
        return None

    # При потере ответа повтор должен вернуть тот же доступ даже после перезапуска службы.
    nonce = hmac.digest(RENEWAL_KEY, b'next:' + token, 'sha256').hex()[:32]
    return issue_credentials(now, expires + TTL - RENEWAL_WINDOW, nonce)


class CredentialServer(HTTPServer):
    request_queue_size = max(32, HTTPServer.request_queue_size)


class CredentialHandler(BaseHTTPRequestHandler):
    timeout = 3

    def reply(self, status, payload=None):
        body = json.dumps(payload).encode() if payload is not None else b''
        self.send_response(status)
        self.send_header('Cache-Control', 'no-store')
        if status == 503:
            self.send_header('Retry-After', '15')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != '/metrics':
            return self.reply(404)
        blocked, stale = read_admission()
        self.reply(200, dict(COUNTS, blocked=blocked, stale=stale, enforce=MODE == 'enforce', public=PUBLIC))

    def do_POST(self):
        if self.path != '/turn-credentials' or self.headers.get_all('Origin') != ['https://ya-gonka.teadev.ru']:
            return self.reply(403)
        if not PUBLIC and self.server.server_port != 9081:
            return self.reply(503)

        lengths = self.headers.get_all('Content-Length', ['0'])
        if 'Transfer-Encoding' in self.headers or len(lengths) != 1 or not re.fullmatch('[0-9]{1,3}', lengths[0]):
            return self.reply(400)
        length = int(lengths[0])
        if length > 128:
            return self.reply(413)
        if length:
            token = self.rfile.read(length)
            access = renew_credentials(token, int(time.time())) if len(token) == length else None
            if not access:
                COUNTS['invalid'] += 1
                return self.reply(403)
            COUNTS['renewed'] += 1
            return self.reply(200, access)

        blocked, _ = read_admission()
        if blocked:
            if MODE == 'enforce':
                COUNTS['rejected'] += 1
                return self.reply(503)
            COUNTS['wouldReject'] += 1
        now = int(time.time())
        COUNTS['issued'] += 1
        self.reply(200, issue_credentials(now, now + TTL, secrets.token_hex(16)))

    def log_message(self, format, *args):
        pass


if __name__ == '__main__':
    servers = [CredentialServer(('127.0.0.1', 9080), CredentialHandler)]
    if not PUBLIC:
        servers.append(CredentialServer(('127.0.0.1', 9081), CredentialHandler))
    while True:
        ready, _, _ = select.select(servers, [], [])
        for server in ready:
            server.handle_request()
