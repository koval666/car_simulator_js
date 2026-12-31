import base64
import hmac
import json
import os
import secrets
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HOST = 'turn.ya-gonka.teadev.ru'
TTL = 3600
SECRET = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'secret').read_bytes().strip()
if len(SECRET) != 64:
    raise ValueError('Некорректный секрет TURN')


def issue_credentials():
    expires = int(time.time()) + TTL
    username = f'{expires}:{secrets.token_hex(16)}'
    password = hmac.digest(SECRET, username.encode(), 'sha1')
    return {
        'provider': 'coturn',
        'ttl': TTL,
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


class CredentialHandler(BaseHTTPRequestHandler):
    timeout = 3

    def do_POST(self):
        if self.path != '/turn-credentials' or self.headers.get_all('Origin') != ['https://ya-gonka.teadev.ru']:
            self.send_error(403)
            return

        body = json.dumps(issue_credentials()).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


if __name__ == '__main__':
    HTTPServer(('127.0.0.1', 9080), CredentialHandler).serve_forever()
