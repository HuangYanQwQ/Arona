#!/usr/bin/env bash
# vpn-route-guard.sh — ensure challenge-VPN traffic bypasses the sing-box TUN policy table.
#
# Environment: another TUN (sing-box) owns policy routing table 2022 (rules 9000-9003), which
# would otherwise capture the TSecBench VPN endpoint traffic. A specific route in the MAIN
# table (looked up with suppress_prefixlength 0) wins over the policy-table default, and the
# `ip rule` ordering lets the main table answer any prefix present there.
#
# Uses a privileged host-network container (arona:local) to add/remove routes without sudo.
#
# Usage: scripts/vpn-route-guard.sh ensure <cidr> [<cidr> ...]     (idempotent)
#        scripts/vpn-route-guard.sh list
#        scripts/vpn-route-guard.sh clear                              (remove tagged guard routes)
set -euo pipefail
CIDRS=()
load_cidrs_file() { # one CIDR per line
  local f="$1"; [ -f "$f" ] || return 0
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] && CIDRS+=("$line")
  done < "$f"
}
MODE="${1:-}"; shift || true
if [ "$MODE" = "ensure" ] && [ "$#" -gt 0 ]; then
  { [ -n "${ARONA_VPN_ROUTES_FILE:-}" ] && load_cidrs_file "$ARONA_VPN_ROUTES_FILE"; } || true
  CIDRS+=("$@")
fi
run_priv() {
  docker run --rm --privileged --network host --entrypoint /bin/bash arona:local -c "$1"
}
case "$MODE" in
  ensure)
    [ "${#CIDRS[@]}" -gt 0 ] || { echo "usage: vpn-route-guard.sh ensure <cidr>..." >&2; exit 2; }
    GW="$(ip route show table main | awk '/^default / {print $3; exit}')"
    DEV="$(ip route show table main | awk '/^default / {print $5; exit}')"
    [ -n "$GW" ] && [ -n "$DEV" ] || { echo "vpn-route-guard: no default route in main table" >&2; exit 1; }
    for cidr in "${CIDRS[@]}"; do
      echo "vpn-route-guard: ensure $cidr via $GW dev $DEV table main (metric 50)"
      run_priv "ip route replace $cidr via $GW dev $DEV table main metric 50"
    done
    echo "vpn-route-guard: active routes:"
    ip route show table main | grep -E ' metric 50' || true
    ;;
  list)
    ip route show table main | grep -E ' metric 50' || echo "(no guard routes)"
    ;;
  clear)
    i=0
    while read -r line; do
      [ -z "$line" ] && continue
      cidr="$(echo "$line" | awk '{print $1}')"
      run_priv "ip route del $cidr table main metric 50" 2>/dev/null || true
      i=$((i+1))
    done < <(ip route show table main | grep -E ' metric 50' || true)
    echo "vpn-route-guard: cleared $i route(s)"
    ;;
  *)
    echo "usage: $0 {ensure <cidr>...|list|clear}" >&2; exit 2 ;;
esac
