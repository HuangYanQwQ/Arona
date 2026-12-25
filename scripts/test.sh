#!/usr/bin/env bash
# Arona local test runner.
#
# Runs (when available):
#   1. TypeScript typecheck:  ./node_modules/.bin/tsc -p tsconfig.json --noEmit
#   2. Vitest suite:          ./node_modules/.bin/vitest run
#   3. Rust crate tests:      cargo test --locked --manifest-path crates/arona-exec/Cargo.toml
#   4. Rust clippy:           cargo clippy --locked -- -D warnings (same manifest)
#
# Continues through all checks, prints a PASS/FAIL/SKIP summary table and exits non-zero if any
# check failed. Never uses real model/benchmark credentials, never prints env values.
#
# Usage: scripts/test.sh [OPTIONS]
#   --skip-ts         Skip TypeScript typecheck and vitest.
#   --skip-vitest     Skip only vitest (typecheck still runs).
#   --skip-rust       Skip Rust cargo test/clippy.
#   --require-rust    Treat a missing crates/arona-exec/Cargo.toml as FAIL instead of SKIP.
#   --vitest <args>   Extra arguments passed to `vitest run` (repeatable; e.g. --vitest tests/unit).
#   --filter <regex>  Run only tests matching --filter via vitest -t <regex>; implies nothing else.
#   -h, --help        Show this help.
#
# Environment:
#   CARGO_TARGET_DIR  Optional cargo target dir override (respected by cargo).
#   CI                If set to "true"/"1", npm/tsc are expected to be installed already.
#
# Exit codes: 0 = all executed checks passed, 1 = at least one failed, 2 = usage/environment error.

set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

SKIP_TS=0
SKIP_VITEST=0
SKIP_RUST=0
REQUIRE_RUST=0
VITEST_EXTRA=()
FILTER=""

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() {
  printf 'test: ERROR: %s\n' "$*" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-ts) SKIP_TS=1; shift ;;
    --skip-vitest) SKIP_VITEST=1; shift ;;
    --skip-rust) SKIP_RUST=1; shift ;;
    --require-rust) REQUIRE_RUST=1; shift ;;
    --vitest)
      [ "$#" -ge 2 ] || die "--vitest requires a value"
      VITEST_EXTRA+=("$2"); shift 2 ;;
    --filter)
      [ "$#" -ge 2 ] || die "--filter requires a value"
      FILTER="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

cd "$ROOT"

CK_NAMES=()
CK_STATUS=()
CK_DETAIL=()
overall=0

record() { # name status detail
  CK_NAMES+=("$1")
  CK_STATUS+=("$2")
  CK_DETAIL+=("$3")
  [ "$2" = "PASS" ] || [ "$2" = "SKIP" ] || overall=1
}

section() {
  printf '\n===== %s =====\n' "$*"
}

TMP_DIR="$ROOT/.tmp"
mkdir -p "$TMP_DIR"
LOG_FILE="$TMP_DIR/test-$$.log"
: > "$LOG_FILE"
cleanup() { rm -f "$LOG_FILE"; }
trap cleanup EXIT

run_check() { # name cmd...
  local name="$1"; shift
  section "$name: $*"
  local rc=0
  "$@" 2>&1 | tee -a "$LOG_FILE" || rc=${PIPESTATUS[0]}
  if [ "$rc" -eq 0 ]; then
    record "$name" "PASS" "$*"
  else
    record "$name" "FAIL" "exit=$rc ($*)"
  fi
}

# --- 1. TypeScript typecheck ---
if [ "$SKIP_TS" -eq 1 ]; then
  record "tsc-typecheck" "SKIP" "--skip-ts given"
  record "vitest" "SKIP" "--skip-ts given"
else
  if [ ! -x node_modules/.bin/tsc ]; then
    record "tsc-typecheck" "FAIL" "node_modules/.bin/tsc missing (run npm ci --legacy-peer-deps)"
  else
    run_check "tsc-typecheck" ./node_modules/.bin/tsc -p tsconfig.json --noEmit
  fi
  if [ "$SKIP_VITEST" -eq 1 ]; then
    record "vitest" "SKIP" "--skip-vitest given"
  elif [ ! -x node_modules/.bin/vitest ]; then
    record "vitest" "FAIL" "node_modules/.bin/vitest missing (run npm ci --legacy-peer-deps)"
  else
    VITEST_CMD=(./node_modules/.bin/vitest run)
    if [ -n "$FILTER" ]; then VITEST_CMD+=(-t "$FILTER"); fi
    if [ "${#VITEST_EXTRA[@]}" -gt 0 ]; then VITEST_CMD+=("${VITEST_EXTRA[@]}"); fi
    run_check "vitest" "${VITEST_CMD[@]}"
  fi
fi

# --- 2. Rust crate tests + clippy ---
CRATE_MANIFEST="crates/arona-exec/Cargo.toml"
if [ "$SKIP_RUST" -eq 1 ]; then
  record "cargo-test" "SKIP" "--skip-rust given"
  record "cargo-clippy" "SKIP" "--skip-rust given"
elif [ ! -f "$CRATE_MANIFEST" ]; then
  if [ "$REQUIRE_RUST" -eq 1 ]; then
    record "cargo-test" "FAIL" "$CRATE_MANIFEST missing (--require-rust)"
    record "cargo-clippy" "FAIL" "$CRATE_MANIFEST missing (--require-rust)"
  else
    record "cargo-test" "SKIP" "$CRATE_MANIFEST missing (crate not implemented yet)"
    record "cargo-clippy" "SKIP" "$CRATE_MANIFEST missing (crate not implemented yet)"
  fi
elif ! command -v cargo >/dev/null 2>&1; then
  record "cargo-test" "FAIL" "cargo not found in PATH"
  record "cargo-clippy" "FAIL" "cargo not found in PATH"
else
  run_check "cargo-test" cargo test --locked --manifest-path "$CRATE_MANIFEST"
  run_check "cargo-clippy" cargo clippy --locked --manifest-path "$CRATE_MANIFEST" -- -D warnings
fi

# --- 3. Summary ---
section "Summary"
printf '%-18s %-6s %s\n' "CHECK" "RESULT" "DETAIL"
printf '%-18s %-6s %s\n' "------------------" "------" "--------------------------------------------"
for i in "${!CK_NAMES[@]}"; do
  printf '%-18s %-6s %s\n' "${CK_NAMES[$i]}" "${CK_STATUS[$i]}" "${CK_DETAIL[$i]}"
done
if [ "$overall" -eq 0 ]; then
  printf '\ntest: PASS (all executed checks green; SKIP items are pending/unimplemented)\n'
  exit 0
else
  printf '\ntest: FAIL (one or more checks failed)\n' >&2
  exit 1
fi
