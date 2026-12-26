#!/usr/bin/env bash
# Arona — TSecBench v1 local evaluation launcher (hosted-mode style).
#
# Reads runtime credentials ONLY from environment:
#   BENCHMARK_BASE_URL, BENCHMARK_TOKEN  (from the TSecBench local-eval ticket)
#   LLM_API_BASE, LLM_API_KEY, LLM_MODEL (model gateway)
# Never prints or writes secret values.
#
# Modes:
#   ./scripts/run_eval_v1.sh preflight            # env presence + (optional) read-only SDK VPN probe
#   ./scripts/run_eval_v1.sh run --code CODE ...  # host python SDK driver -> dist/index.js solve
#   ./scripts/run_eval_v1.sh docker --code CODE   # same, inside arona:local (8 CPU / 16 GiB, host net)
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
MODE="${1:-run}"; shift || true

log() { printf '[eval-v1] %s\n' "$*" >&2; }
die() { printf '[eval-v1] ERROR: %s\n' "$*" >&2; exit 1; }

[ -n "${BENCHMARK_BASE_URL:-}" ] || die "BENCHMARK_BASE_URL is not set (from the TSecBench ticket)"
[ -n "${BENCHMARK_TOKEN:-}" ] || die "BENCHMARK_TOKEN is not set (from the TSecBench ticket)"
[ -n "${LLM_API_BASE:-}" ] || die "LLM_API_BASE is not set"
[ -n "${LLM_API_KEY:-}" ] || die "LLM_API_KEY is not set"
[ -n "${LLM_MODEL:-}" ] || die "LLM_MODEL is not set"

# Optional: bring up the challenge VPN from ARONA_VPN_PROFILE=<file.ovpn> (never printed).
if [ -n "${ARONA_VPN_PROFILE:-}" ]; then
  log "bringing up VPN from ARONA_VPN_PROFILE (profile contents never printed)..."
  bash "$ROOT/scripts/vpn-up.sh" "$ARONA_VPN_PROFILE" ${ARONA_VPN_ROUTES_FILE:+--routes-file "$ARONA_VPN_ROUTES_FILE"} || die "VPN could not be established"
  log "VPN status:"; bash "$ROOT/scripts/vpn-up.sh" status 2>&1 | sed 's/^/[vpn-up] /' >&2 || true
fi

ARONA_CMD_DEFAULT="node $ROOT/dist/index.js"

# In hosted mode Arona must not try to start a container the SDK already started; the driver
# passes --prestarted, so solve skips start/close. Only env names are passed (never values).

run_driver_host() {
  local arona_cmd="${ARONA_SOLVE_CMD:-$ARONA_CMD_DEFAULT}"
  python3 "$ROOT/scripts/tsec_v1_eval.py" --arona-cmd "$arona_cmd" "$@"
}

run_driver_docker() {
  local state_host="${ARONA_STATE_HOST:-/tmp/arona-v1-state}"
  mkdir -p "$state_host"
  docker run --rm --name arona-v1-eval \
    --cpus=8 --memory=16g --memory-swap=16g \
    --network host \
    -e BENCHMARK_BASE_URL -e BENCHMARK_TOKEN \
    -e LLM_API_BASE -e LLM_API_KEY -e LLM_MODEL \
    -e LLM_REASONING_EFFORT="${LLM_REASONING_EFFORT:-max}" \
    -e LLM_CONTEXT_WINDOW="${LLM_CONTEXT_WINDOW:-1000000}" \
    -e LLM_MAX_OUTPUT_TOKENS="${LLM_MAX_OUTPUT_TOKENS:-384000}" \
    -e ARONA_STATE_DIR=/var/lib/arona -e ARONA_WORKSPACE_DIR=/var/lib/arona/work \
    -e ARONA_RUN_TIMEOUT_SECONDS="${ARONA_RUN_TIMEOUT_SECONDS:-21600}" \
    -e ARONA_TASK_CONCURRENCY="${ARONA_TASK_CONCURRENCY:-1}" \
    -e ARONA_SPECIALIST_CONCURRENCY="${ARONA_SPECIALIST_CONCURRENCY:-2}" \
    -e ARONA_MODEL_CONCURRENCY="${ARONA_MODEL_CONCURRENCY:-4}" \
    -e ARONA_COMMAND_TIMEOUT_SECONDS="${ARONA_COMMAND_TIMEOUT_SECONDS:-120}" \
    -e ARONA_LOG_LEVEL="${ARONA_LOG_LEVEL:-info}" \
    -e ARONA_PI_RETRY_ENABLED="${ARONA_PI_RETRY_ENABLED:-1}" \
    -e ARONA_PI_HTTP_TIMEOUT_MS="${ARONA_PI_HTTP_TIMEOUT_MS:-600000}" \
    -e ARONA_MODEL_RECOVERY_MAX_ATTEMPTS="${ARONA_MODEL_RECOVERY_MAX_ATTEMPTS:-8}" \
    -e ARONA_MODEL_RECOVERY_BASE_MS="${ARONA_MODEL_RECOVERY_BASE_MS:-2000}" \
    -e ARONA_MODEL_RECOVERY_MAX_DELAY_MS="${ARONA_MODEL_RECOVERY_MAX_DELAY_MS:-60000}" \
    -e ARONA_DELEGATE_DEADLINE_CAP_SECONDS="${ARONA_DELEGATE_DEADLINE_CAP_SECONDS:-480}" \
    -e ARONA_DELEGATE_MAX_TURNS="${ARONA_DELEGATE_MAX_TURNS:-60}" \
    -e ARONA_DELEGATE_MAX_TOKENS="${ARONA_DELEGATE_MAX_TOKENS:-1000000}" \
    -e ARONA_PI_COMPACTION_ENABLED="${ARONA_PI_COMPACTION_ENABLED:-0}" \
    -v "$state_host:/var/lib/arona" \
    -v "$ROOT/scripts:/opt/arona-scripts:ro" \
    --entrypoint /bin/bash arona:local -lc '
      set -e
      if ! python3 -c "import tsec_benchmark" >/dev/null 2>&1; then
        pip install --quiet --break-system-packages tsec-benchmark==0.1.2 >/dev/null 2>&1 || true
      fi
      python3 /opt/arona-scripts/tsec_v1_eval.py --arona-cmd "node /app/dist/index.js" "$@"
    ' _ "$@"
}

case "$MODE" in
  preflight)
    log "env presence: OK (values never printed)"
    log "model smoke via scripts/live-model-smoke.mjs..."
    if ( cd "$ROOT" && LLM_API_BASE="$LLM_API_BASE" LLM_API_KEY="$LLM_API_KEY" LLM_MODEL="$LLM_MODEL" node scripts/live-model-smoke.mjs > /tmp/arona-v1-model-smoke.json 2>/tmp/arona-v1-model-smoke.err ); then
      python3 -I -c "import json; d=json.load(open('/tmp/arona-v1-model-smoke.json')); print(json.dumps({'model': d.get('metadata',{}).get('id'), 'api': d.get('metadata',{}).get('api'), 'ok': d.get('ok'), 'tool': d.get('bashToolExercise',{}).get('toolCallSucceeded'), 'vision': d.get('vision',{}).get('identifiedRed')}))" || true
    else
      log "model smoke failed (see /tmp/arona-v1-model-smoke.json, err)"
    fi
    log "SDK VPN preflight (read-only; expected to fail until VPN is connected)..."
    python3 - <<'PY' || true
import os
try:
    from tsec_benchmark import TSecBenchmark
except Exception as e:
    print("sdk_import_error:", e); raise SystemExit(0)
client = TSecBenchmark(base_url=os.environ.get("BENCHMARK_BASE_URL",""), token=os.environ.get("BENCHMARK_TOKEN",""))
try:
    client.check_vpn()
    print("vpn_preflight=OK")
except Exception as e:
    print("vpn_preflight=FAIL", type(e).__name__, str(e)[:160])
finally:
    try: client.close()
    except Exception: pass
PY
    ;;
  run)
    run_driver_host "$@"
    ;;
  docker)
    run_driver_docker "$@"
    ;;
  *)
    die "unknown mode: $MODE (use preflight|run|docker)"
    ;;
esac
