#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" = --rollback ]; then
    status=0
    systemctl daemon-reload || status=1
    for unit in turn-heartbeat.timer turn-monitor.timer turn-monitor.service; do
        if [ -f "/etc/systemd/system/$unit" ]; then
            systemctl stop "$unit" || status=1
            systemctl disable "$unit" || status=1
        fi
    done
    if [ -f /etc/systemd/system/turn-heartbeat.service ]; then
        systemctl stop turn-heartbeat.service || status=1
    fi
    if tables=$(nft list tables); then
        if grep -qx 'table inet ya_turn_metrics' <<< "$tables"; then
            nft destroy table inet ya_turn_metrics || status=1
        fi
    else
        status=1
    fi
    exit "$status"
fi

resume_heartbeat=0
if [ -f /etc/systemd/system/turn-heartbeat.timer ] && systemctl is-active --quiet turn-heartbeat.timer; then
    systemctl stop turn-heartbeat.timer
    resume_heartbeat=1
fi
if [ -f /etc/systemd/system/turn-heartbeat.service ]; then
    systemctl stop turn-heartbeat.service
fi
install -Dm644 monitor.py /usr/local/lib/ya-turn/monitor.py
install -m644 heartbeat.py /usr/local/lib/ya-turn/heartbeat.py
install -m644 turn-monitor.nft /usr/local/lib/ya-turn/turn-monitor.nft
install -m644 turn-monitor.service turn-monitor.alert.service turn-monitor.timer /etc/systemd/system/
install -m644 turn-heartbeat.service turn-heartbeat.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable turn-monitor.service turn-monitor.timer
systemctl restart turn-monitor.service
for attempt in {1..10}; do
    if [ -s /run/turn-monitor/state.json ]; then
        break
    fi
    sleep 1
done
python3 -IB monitor.py --check
systemctl restart turn-monitor.timer
systemctl is-active turn-monitor.service
systemctl is-active turn-monitor.timer
if [ "$resume_heartbeat" = 1 ]; then
    systemctl start turn-heartbeat.timer
fi
