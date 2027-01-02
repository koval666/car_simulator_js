#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

lib=/usr/local/lib/ya-turn
units=/etc/systemd/system
proxy=/etc/haproxy/haproxy.cfg
pointer=/etc/ya-turn/update-backup
files=(
    "$proxy" "$lib/credentials.py" "$units/turn-credentials.service"
    "$lib/monitor.py" "$lib/turn-monitor.nft" "$units/turn-monitor.service"
    "$units/turn-monitor.timer" "$units/turn-monitor.alert.service"
    "$lib/heartbeat.py" "$units/turn-heartbeat.service" "$units/turn-heartbeat.timer"
)

save_previous() {
    backup=$(mktemp -d /var/backups/ya-turn.XXXXXXXX)
    for file in "${files[@]}"; do
        if [ -f "$file" ]; then
            cp -p --parents "$file" "$backup/"
        fi
    done
    for unit in turn-credentials.service turn-monitor.service turn-monitor.timer turn-heartbeat.timer; do
        if systemctl is-active --quiet "$unit"; then
            touch "$backup/$unit.active"
        fi
        if systemctl is-enabled --quiet "$unit" 2>/dev/null; then
            touch "$backup/$unit.enabled"
        fi
    done
}

rollback() {
    trap - ERR HUP INT TERM
    local monitor_status=0
    backup=$(cat "$pointer")
    [[ "$backup" =~ ^/var/backups/ya-turn\.[[:alnum:]]{8}$ ]]
    haproxy -c -f "$backup$proxy"
    if ! grep -q TURN_PUBLIC "$backup$lib/credentials.py" &&
        ! grep -qx TURN_PUBLIC=1 /etc/ya-turn/admission.env 2>/dev/null; then
        systemctl stop turn-credentials
        systemctl disable turn-credentials
    elif [ ! -e "$backup/turn-credentials.service.active" ]; then
        systemctl stop turn-credentials
    fi
    if [ -f "$units/turn-monitor.service" ] || [ -f "$units/turn-monitor.timer" ] ||
        [ -f "$units/turn-heartbeat.timer" ] || [ -f "$units/turn-heartbeat.service" ]; then
        bash monitor-install.sh --rollback || monitor_status=$?
    fi

    for file in "${files[@]}"; do
        if [ -f "$backup$file" ]; then
            cp -p "$backup$file" "$file"
        elif [ -f "$file" ]; then
            unlink "$file"
        fi
    done
    systemctl daemon-reload
    systemctl try-restart turn-credentials
    systemctl reload haproxy
    for unit in turn-monitor.service turn-monitor.timer turn-heartbeat.timer; do
        if [ -e "$backup/$unit.enabled" ]; then
            systemctl enable "$unit"
        fi
        if [ -e "$backup/$unit.active" ]; then
            systemctl start "$unit"
        fi
    done
    systemctl is-active coturn
    systemctl is-active haproxy
    return "$monitor_status"
}

if [ "${1:-}" = --rollback ]; then
    rollback
    exit 0
fi
[ "${1:-}" = --update ]
systemctl is-active --quiet coturn
systemctl is-active --quiet haproxy
ip=$(getent ahostsv4 turn.ya-gonka.teadev.ru | awk 'NR == 1 {print $1}')
ip -4 -o addr show scope global | grep -Fq " $ip/"
test -f "$lib/credentials.py"
test -f "$units/turn-credentials.service"
save_previous
sed "s/@IP@/$ip/g" haproxy.cfg > "$backup/new.cfg"
haproxy -c -f "$backup/new.cfg"
printf '%s\n' "$backup" > "$pointer.new"
mv "$pointer.new" "$pointer"
trap 'rollback; exit 1' ERR HUP INT TERM
if [ -e "$backup/turn-heartbeat.timer.active" ]; then
    systemctl stop turn-heartbeat.timer turn-heartbeat.service
fi
install -m644 credentials.py "$lib/credentials.py"
install -m644 turn-credentials.service "$units/turn-credentials.service"
systemctl daemon-reload
systemctl try-restart turn-credentials
install -m644 "$backup/new.cfg" "$proxy"
systemctl reload haproxy
bash monitor-install.sh
systemctl is-active coturn
systemctl is-active haproxy
if [ -e "$backup/turn-credentials.service.active" ]; then
    systemctl is-active turn-credentials
fi
if [ -e "$backup/turn-heartbeat.timer.active" ]; then
    systemctl start turn-heartbeat.timer
fi
trap - ERR HUP INT TERM
printf 'Backup: %s\n' "$backup"
