#!/usr/bin/env bash
# vpn-up.sh — bring up the TSecBench challenge VPN (OpenVPN profile) for local evaluation and
# make sure policy routing (sing-box table 2022) does not swallow the VPN tunnel traffic.
#
# Usage:
#   scripts/vpn-up.sh <file.ovpn> [--routes-file FILE]
#   scripts/vpn-up.sh status
#   scripts/vpn-up.sh down
#
# Strategy:
#  1. Try openvpn3 config-import + session-start --background (preferred, manages tun itself).
#  2. Fallback: classic openvpn (has cap_net_admin/cap_net_raw) with --daemon:
#     it creates a tun device and adds its own routes in the MAIN table, but its routes go to
#     the tunnel gateway; because sing-box policy rules (9000-9003) use table 2022, a specific
#     main-table route is only consulted for prefixes present in main. We use
#     scripts/vpn-route-guard.sh (privileged container, --network host) to add MAIN-table
#     routes for the VPN peer + target ranges once the profile is parsed.
#  3. Never prints profile contents or secrets.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ACTION="${1:-}"; shift || true
log(){ printf '[vpn-up] %s\n' "$*" >&2; }
die(){ printf '[vpn-up] ERROR: %s\n' "$*" >&2; exit 1; }

parse_ovpn() { # emit "remote <host> <port>" and routes/networks safely (no keys/certs)
  local f="$1"
  [ -f "$f" ] || die "profile not found: $f"
  chmod 600 "$f" 2>/dev/null || true
  python3 -I - "$f" <<'PY'
import re,sys
txt=open(sys.argv[1],errors='replace').read()
# strip inline key/cert blocks before scanning
txt=re.sub(r'<[a-zA-Z0-9_-]+>.*?</[a-zA-Z0-9_-]+>','',txt,flags=re.S)
rem=[]; routes=[]; proto='udp'; dev='tun'
for line in txt.splitlines():
    parts=line.split()
    if not parts or parts[0].startswith('#'): continue
    if parts[0]=='remote' and len(parts)>=3: rem.append((parts[1],parts[2]))
    elif parts[0]=='proto' and len(parts)>=2: proto=parts[1]
    elif parts[0]=='dev' and len(parts)>=2: dev=parts[1]
    elif parts[0]=='route' and len(parts)>=3: routes.append(parts[1]+'/'+str(32 if parts[2] in ('255.255.255.255','') else 'mask'))
print('PROTO',proto); print('DEV',dev)
for h,p in rem[:4]: print('REMOTE',h,p)
for r in routes[:20]: print('ROUTE',r)
PY
}

case "$ACTION" in
  status)
    openvpn3 sessions-list 2>&1 | head -8 || true
    ip -br link 2>/dev/null | grep -E 'tun|tap' || true
    ip route show table main | grep -E ' metric 50' || true
    ;;
  down)
    for s in $(openvpn3 sessions-list 2>/dev/null | awk '/Session path/ {print $3}' || true); do
      openvpn3 session-manage --path "$s" --disconnect 2>/dev/null || true
    done
    pkill -f 'openvpn.*--config.*arona' 2>/dev/null || true
    bash "$ROOT/scripts/vpn-route-guard.sh" clear || true
    ;;
  up|""|*.ovpn|*/*)
    if [ "$ACTION" = "up" ] || [ -z "$ACTION" ]; then OVPN=""; else OVPN="$ACTION"; fi
    shift || true
    ROUTES_FILE=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --routes-file) ROUTES_FILE="$2"; shift 2 ;;
        *) die "unknown arg: $1" ;;
      esac
    done
    [ -n "$OVPN" ] || die "usage: vpn-up.sh <file.ovpn> [--routes-file FILE]"
    [ -f "$OVPN" ] || die "profile not found: $OVPN"
    cp -f "$OVPN" /tmp/arona-vpn-profile.ovpn 2>/dev/null || true
    chmod 600 /tmp/arona-vpn-profile.ovpn 2>/dev/null || true
    log "parsing profile (metadata only)..."
    parse_ovpn /tmp/arona-vpn-profile.ovpn > /tmp/arona-vpn-meta.txt || true
    cat /tmp/arona-vpn-meta.txt >&2
    REMOTE_IPS="$(awk '/^REMOTE/ {print $2}' /tmp/arona-vpn-meta.txt | head -4)"
    log "remote endpoints: ${REMOTE_IPS:-none}"
    # 1) Try openvpn3 (preferred; handles routes/tun/DNS)
    N="/tmp/arona-vpn-$(date +%s)"
    if openvpn3 config-import -c /tmp/arona-vpn-profile.ovpn -n "$N" >/tmp/arona-vpn-import.log 2>&1; then
      log "openvpn3 imported; starting session in background..."
      if openvpn3 session-start --config "$N" --background --timeout 25 >/tmp/arona-vpn-start.log 2>&1; then
        sleep 4
        if openvpn3 sessions-list 2>/dev/null | grep -q "Session path"; then
          log "openvpn3 session up"
          if [ -n "$ROUTES_FILE" ] && [ -f "$ROUTES_FILE" ]; then
            bash "$ROOT/scripts/vpn-route-guard.sh" ensure $(cat "$ROUTES_FILE" | tr '\n' ' ') || true
          fi
          exit 0
        fi
      fi
      tail -5 /tmp/arona-vpn-start.log >&2 || true
    else
      tail -5 /tmp/arona-vpn-import.log >&2 || true
    fi
    # 2) Fallback: classic openvpn with file caps (no sudo needed)
    log "falling back to classic openvpn --daemon (cap_net_admin)..."
    PIDF=/tmp/arona-vpn.pid
    [ -f "$PIDF" ] && kill "$(cat "$PIDF")" 2>/dev/null || true
    openvpn --config /tmp/arona-vpn-profile.ovpn --daemon arona-vpn --writepid "$PIDF" \
      --log /tmp/arona-vpn-classic.log --verb 3 --dev-node /dev/net/tun 2>/tmp/arona-vpn-launch.err || true
    sleep 5
    if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then
      log "classic openvpn running (pid $(cat "$PIDF"))"
      if [ -n "$ROUTES_FILE" ] && [ -f "$ROUTES_FILE" ]; then
        bash "$ROOT/scripts/vpn-route-guard.sh" ensure $(cat "$ROUTES_FILE" | tr '\n' ' ') || true
      fi
      exit 0
    fi
    log "classic openvpn failed to start; tail of log:"
    tail -8 /tmp/arona-vpn-classic.log >&2 || true
    tail -8 /tmp/arona-vpn-launch.err >&2 || true
    exit 1
    ;;
  *)
    die "unknown action: $ACTION (use <file.ovpn>|status|down)"
    ;;
esac
