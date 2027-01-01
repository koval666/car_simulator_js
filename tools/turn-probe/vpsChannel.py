import http.client
import ipaddress
import json
import os
import re
import runpy
import secrets
import select
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


STAGE_SECONDS = {'smoke': 2, 'full': 5, 'limit': 5, 'steady': 30}


class StopMeasurement(Exception):
    pass


class IperfFailure(StopMeasurement):
    def __init__(self, reason, index, code=None):
        super().__init__(reason)
        self.index = index
        self.code = code


def ensure_idle(relay_allocations):
    client = http.client.HTTPConnection('127.0.0.1', 9080, timeout=1)
    try:
        client.request('GET', '/metrics')
        response = client.getresponse()
        if response.status != 200 or json.loads(response.read(4096))['public'] is not False:
            raise StopMeasurement('public')
    finally:
        client.close()
    if relay_allocations():
        raise StopMeasurement('busy')


def socket_ports(protocol, state=None):
    with open('/proc/net/' + protocol) as sockets:
        next(sockets)
        for line in sockets:
            fields = line.split()
            if state is None or fields[3] == state:
                yield int(fields[1].split(':')[1], 16)


def free_ports():
    occupied = set()
    for protocol in ('tcp', 'udp', 'tcp6', 'udp6'):
        occupied.update(socket_ports(protocol))
    return secrets.SystemRandom().sample([p for p in range(20000, 30000) if p not in occupied], 2)


def nft(*args, rules=None):
    return subprocess.run(['/usr/sbin/nft', *args], input=rules, capture_output=True, text=True,
                          check=True, timeout=2).stdout


def protect_ports(table, ports, peer, ssh_port, mode):
    quota = {'smoke': 5_000_000, 'full': 300_000_000, 'limit': 1_050_000_000, 'steady': 1_150_000_000}[mode]
    lifetime = 75 if mode == 'smoke' else 225
    monitored = '{ ' + ', '.join(map(str, ports)) + ' }'
    nft('-f', '-', rules=f'''
create table inet {table}
table inet {table} {{
    counter background {{ }}
    set clients {{
        type ipv4_addr
        flags timeout
        elements = {{ {peer} timeout {lifetime}s }}
    }}
    chain probe {{
        quota over {quota} bytes drop
        accept
    }}
    chain incoming {{
        type filter hook input priority filter; policy accept;
        ip saddr {peer} tcp dport {ssh_port} return
        ip saddr @clients meta l4proto {{ tcp, udp }} th dport {monitored} jump probe
        meta l4proto {{ tcp, udp }} th dport {monitored} drop
        iifname != "lo" counter name background
    }}
    chain outgoing {{
        type filter hook output priority filter; policy accept;
        ip daddr {peer} tcp sport {ssh_port} return
        ip daddr @clients meta l4proto {{ tcp, udp }} th sport {monitored} jump probe
        meta l4proto {{ tcp, udp }} th sport {monitored} drop
        oifname != "lo" counter name background
    }}
}}
''')


def background_bytes(table):
    data = json.loads(nft('-j', 'list', 'counter', 'inet', table, 'background'))
    return next(entry['counter']['bytes'] for entry in data['nftables'] if 'counter' in entry)


def prepare_server(directory):
    source = Path('/root/ya-gonka-iperf3/usr')
    library = source / 'lib/x86_64-linux-gnu'
    shutil.copy(source / 'bin/iperf3', directory)
    for name in ('libiperf.so.0', 'libsctp.so.1'):
        shutil.copy(library / name, directory)
    os.chmod(directory, 0o755)


def start_server(directory, address, port, mode):
    bitrate_limit = {'smoke': '2M/2', 'full': '39M/2', 'limit': '110M/2', 'steady': '44M/2'}[mode]
    return subprocess.Popen(
        [directory + '/iperf3', '-s', '-1', '-4', '-B', address, '-p', str(port),
         '--idle-timeout', '6', '--server-max-duration', str(STAGE_SECONDS[mode]),
         '--server-bitrate-limit', bitrate_limit],
        user='nobody', group='nogroup', extra_groups=[], env={'LD_LIBRARY_PATH': directory},
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def serve(directory, address, ports, mode, check):
    servers = []
    try:
        for index, port in enumerate(ports):
            try:
                servers.append(start_server(directory, address, port, mode))
            except OSError:
                raise IperfFailure('iperfStart', index)
        deadline = time.monotonic() + 2
        while True:
            listening = set(socket_ports('tcp', '0A'))
            for index, server in enumerate(servers):
                if server.poll() is not None:
                    raise IperfFailure('iperfStart', index, server.returncode)
            if listening.issuperset(ports):
                break
            if time.monotonic() >= deadline:
                raise IperfFailure('iperfStart', next(i for i, port in enumerate(ports) if port not in listening))
            time.sleep(0.025)

        print(json.dumps({'ports': ports}))
        deadline = time.monotonic() + STAGE_SECONDS[mode] + 10
        while True:
            running = []
            for index, server in enumerate(servers):
                if server.poll() is None:
                    running.append(index)
                elif server.returncode != 0:
                    raise IperfFailure('iperfExit', index, server.returncode)
            if not running:
                break
            if time.monotonic() >= deadline:
                raise IperfFailure('iperfTimeout', running[0])
            if select.select([sys.stdin], [], [], 0.2)[0]:
                raise StopMeasurement('failed')
            check()
        check(force=True)
        print(json.dumps({'done': True}))
    finally:
        for server in servers:
            if server.poll() is None:
                server.kill()
            server.wait(timeout=1)


def measure(table, mode):
    peer, _, address, ssh_port = os.environ['SSH_CONNECTION'].split()
    peer = ipaddress.IPv4Address(peer)
    address = str(ipaddress.IPv4Address(address))
    ssh_port = int(ssh_port)
    if not peer.is_global or not 1 <= ssh_port <= 65535:
        raise StopMeasurement('failed')
    relay_allocations = runpy.run_path('/usr/local/lib/ya-turn/monitor.py')['relay_allocations']
    ensure_idle(relay_allocations)
    ports = free_ports()
    if ssh_port in ports:
        raise StopMeasurement('failed')
    protect_ports(table, ports, peer, ssh_port, mode)
    last_bytes = background_bytes(table)
    last_time = time.monotonic()

    def check(force=False):
        nonlocal last_bytes, last_time
        elapsed = time.monotonic() - last_time
        if not force and elapsed < 1:
            return
        ensure_idle(relay_allocations)
        current = background_bytes(table)
        if current - last_bytes > 12500 * max(1, elapsed):
            raise StopMeasurement('busy')
        if elapsed >= 1:
            last_bytes, last_time = current, time.monotonic()

    with tempfile.TemporaryDirectory() as directory:
        prepare_server(directory)
        time.sleep(2)
        for index, request in enumerate(sys.stdin.buffer):
            if request not in (b'1\n', b'2\n'):
                raise StopMeasurement('failed')
            if mode == 'steady' and (index >= 4 or request != b'2\n'):
                raise StopMeasurement('failed')
            check(force=True)
            serve(directory, address, ports[:int(request)], mode, check)


if __name__ == '__main__':
    try:
        table, mode = sys.argv[1:3]
        if not re.fullmatch(r'ya_channel_[0-9a-f]{20}', table) or mode not in STAGE_SECONDS:
            raise StopMeasurement('failed')
        measure(table, mode)
    except IperfFailure as error:
        print(json.dumps({'error': str(error), 'index': error.index, 'code': error.code}))
        sys.exit(1)
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, StopMeasurement) else 'failed'}))
        sys.exit(1)
