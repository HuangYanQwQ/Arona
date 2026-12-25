#!/usr/bin/env bash
# Arona container entrypoint (deploy/Dockerfile).
#
# Usage:
#   docker run <image>                       -> arona run
#   docker run <image> run [args...]         -> arona run
#   docker run <image> doctor [--tools]      -> arona doctor (env values never printed)
#   docker run <image> version               -> arona version
#   docker run <image> mock-e2e              -> arona mock-e2e
#   docker run <image> bash -lc '<cmd>'      -> exec the given command directly
#
# Security/SRE rules:
#   - Required env variable NAMES are validated for `run` only; values are never printed.
#   - /var/lib/arona (ARONA_STATE_DIR) and its runtime subdirs are created 0700 if missing.
#   - SIGTERM/SIGINT/SIGHUP received by PID 1 are forwarded to the Node supervisor.
#   - Non-arona commands are exec'd directly so the requested process is PID 1.
set -euo pipefail
umask 077

APP_DIR="${ARONA_APP_DIR:-/app}"
NODE_BIN="${ARONA_NODE_BIN:-node}"
STATE_DIR="${ARONA_STATE_DIR:-/var/lib/arona}"
WORKSPACE_DIR="${ARONA_WORKSPACE_DIR:-/var/lib/arona/work}"

say() {
  printf 'arona-entrypoint: %s\n' "$*" >&2
}

# Create the runtime state/workspace directories with restrictive (0700) permissions when
# missing. Only names/paths are ever printed. `strict` fails closed for `run`; other
# subcommands (doctor/version) tolerate permission errors so they can report them.
ensure_runtime_dirs() {
  local strict="${1:-relaxed}" d
  for d in "$STATE_DIR" "$WORKSPACE_DIR" "$STATE_DIR/logs" "$STATE_DIR/sessions" "$STATE_DIR/runs"; do
    if [ ! -d "$d" ]; then
      if ! mkdir -p "$d" 2>/dev/null; then
        if [ "$strict" = "strict" ]; then
          say "ERROR: cannot create runtime directory: $d"
          return 1
        fi
        continue
      fi
      chmod 0700 "$d" 2>/dev/null || true
    fi
  done
  # State root holds SQLite DB, sessions, logs and reports: always keep it root-only.
  chmod 0700 "$STATE_DIR" 2>/dev/null || true
  return 0
}

# Validate that required variable NAMES are present and non-empty. Never echoes values.
# LLM_API_BASE / LLM_API_KEY accept the explicit compatibility aliases OPENAI_BASE_URL /
# OPENAI_API_KEY (see docs/CONTRACTS.md §1.2).
validate_run_env() {
  local missing=() v
  for v in BENCHMARK_BASE_URL BENCHMARK_TOKEN LLM_API_BASE LLM_API_KEY LLM_MODEL; do
    case "$v" in
      LLM_API_BASE)
        if [ -z "${LLM_API_BASE:-}" ] && [ -z "${OPENAI_BASE_URL:-}" ]; then missing+=("$v"); fi ;;
      LLM_API_KEY)
        if [ -z "${LLM_API_KEY:-}" ] && [ -z "${OPENAI_API_KEY:-}" ]; then missing+=("$v"); fi ;;
      *)
        if [ -z "${!v:-}" ]; then missing+=("$v"); fi ;;
    esac
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    say "missing required environment variable(s): ${missing[*]}"
    say "set the listed variables in the container environment; their values are never printed"
    return 1
  fi
  return 0
}

# Run the Node control plane as a child and forward termination signals to it.
# Using a child + trap (instead of exec) keeps explicit SIGTERM/SIGINT/SIGHUP forwarding for
# orchestrators that signal PID 1 only; the wait loop preserves Node's exit code.
run_arona_node() {
  local child=""
  local rc=0
  "$NODE_BIN" "$APP_DIR/dist/index.js" "$@" &
  child=$!
  trap 'kill -TERM "$child" 2>/dev/null || true' TERM
  trap 'kill -INT "$child" 2>/dev/null || true' INT
  trap 'kill -HUP "$child" 2>/dev/null || true' HUP
  set +e
  while :; do
    wait "$child"
    rc=$?
    if kill -0 "$child" 2>/dev/null; then
      # wait was interrupted by a forwarded signal; keep waiting for graceful shutdown.
      continue
    fi
    break
  done
  set -e
  exit "$rc"
}

if [ "$#" -eq 0 ]; then
  set -- run
fi

# Allow `arona-entrypoint.sh arona <subcommand>` in addition to `arona-entrypoint.sh <subcommand>`.
if [ "$1" = "arona" ]; then
  shift
  if [ "$#" -eq 0 ]; then
    set -- run
  fi
fi

case "$1" in
  run)
    if ! validate_run_env; then
      exit 2
    fi
    if ! ensure_runtime_dirs strict; then
      exit 1
    fi
    run_arona_node "$@"
    ;;
  doctor|version|mock-e2e|help|--help|-h|--version|-v)
    ensure_runtime_dirs relaxed || true
    run_arona_node "$@"
    ;;
  *)
    # Arbitrary command override, e.g. `bash -lc 'arona-exec --self-test'`.
    ensure_runtime_dirs relaxed || true
    exec "$@"
    ;;
esac
