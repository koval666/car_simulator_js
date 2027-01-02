#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

case "${1:-}" in
    --update|--rollback) exec bash update.sh "$@" ;;
    "") ;;
    *) exit 2 ;;
esac

domain=turn.ya-gonka.teadev.ru
ip=$(getent ahostsv4 "$domain" | awk 'NR == 1 {print $1}')
ip -4 -o addr show scope global | grep -Fq " $ip/"
if ! dpkg-query -W -f='${Status}' coturn 2>/dev/null | grep -q 'install ok installed'; then
    systemctl mask --runtime coturn.service haproxy.service
fi
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends coturn certbot haproxy nftables \
    git ca-certificates openssl build-essential cmake pkg-config libssl-dev libevent-dev libsqlite3-dev libmicrohttpd-dev
systemctl unmask --runtime coturn.service haproxy.service

version=4.19.2
server=/usr/local/lib/ya-turn/turnserver-$version
if [ ! -x "$server" ]; then
    source_dir=$(mktemp -d /var/tmp/coturn.XXXXXXXX)
    git clone --depth=1 --branch "$version" https://github.com/coturn/coturn.git "$source_dir"
    test "$(git -C "$source_dir" rev-parse "refs/tags/$version")" = 6356fe1079ebfc78a115c726e31498b33087b202
    test "$(git -C "$source_dir" rev-parse HEAD)" = 32d62f3be6180bd9e870e5d5bb4c047075b4627c
    cmake -S "$source_dir" -B "$source_dir/build" -DCMAKE_BUILD_TYPE=Release
    cmake --build "$source_dir/build" --target turnserver -j 1
    install -Dm755 "$source_dir/build/bin/turnserver" "$server"
fi

certbot certonly --non-interactive --keep-until-expiring --agree-tos --register-unsafely-without-email --standalone -d "$domain"
install -d /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/ya-turn <<'HOOK'
#!/bin/sh
set -eu
[ "$RENEWED_LINEAGE" = /etc/letsencrypt/live/turn.ya-gonka.teadev.ru ] || exit 0
umask 077
cat "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem" > /etc/haproxy/turn.pem.new
mv /etc/haproxy/turn.pem.new /etc/haproxy/turn.pem
if systemctl is-active --quiet haproxy; then
    systemctl reload haproxy
fi
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/ya-turn
RENEWED_LINEAGE="/etc/letsencrypt/live/$domain" /etc/letsencrypt/renewal-hooks/deploy/ya-turn

install -d -m 700 /etc/ya-turn
if [ ! -e /etc/ya-turn/admission.env ]; then
    (umask 077; printf 'TURN_PUBLIC=0\nTURN_ADMISSION=observe\n' > /etc/ya-turn/admission.env)
fi
if [ ! -e /etc/ya-turn/secret ]; then
    (umask 077; openssl rand -hex 32 > /etc/ya-turn/secret)
fi
grep -qxE '[0-9a-f]{64}' /etc/ya-turn/secret
sed "s/@IP@/$ip/g" turnserver.conf > /etc/ya-turn/turnserver.conf
printf 'static-auth-secret=' >> /etc/ya-turn/turnserver.conf
cat /etc/ya-turn/secret >> /etc/ya-turn/turnserver.conf
install -m 640 -g turnserver /etc/ya-turn/turnserver.conf /etc/turnserver.conf
sed "s/@IP@/$ip/g" haproxy.cfg > /etc/haproxy/haproxy.cfg
haproxy -c -f /etc/haproxy/haproxy.cfg

install -d /etc/systemd/system/coturn.service.d
cat > /etc/systemd/system/coturn.service.d/ya-turn.conf <<UNIT
[Unit]
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
ExecStart=
ExecStart=$server -c /etc/turnserver.conf --pidfile=
ExecStartPre=+/usr/sbin/nft -f /etc/ya-turn/relay.nft
LimitCORE=0
RestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK
UNIT
cat > /etc/ya-turn/relay.nft <<'RULES'
destroy table ip ya_turn
table ip ya_turn {
    chain output {
        type filter hook output priority filter; policy accept;
        meta skuid "turnserver" udp sport 49152-50175 fib daddr type local udp dport != 49152-50175 drop
        meta skuid "turnserver" udp sport 49152-50175 fib daddr type broadcast drop
    }
}
RULES

install -Dm644 credentials.py /usr/local/lib/ya-turn/credentials.py
install -m644 turn-credentials.service /etc/systemd/system/turn-credentials.service
systemctl daemon-reload
systemctl enable coturn turn-credentials haproxy certbot.timer
systemctl restart coturn turn-credentials haproxy
systemctl start certbot.timer
for unit in coturn turn-credentials haproxy certbot.timer; do
    systemctl is-active "$unit"
done
bash monitor-install.sh
"$server" --version
dpkg-query -W coturn certbot haproxy nftables python3
