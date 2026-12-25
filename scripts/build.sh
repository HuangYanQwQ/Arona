#!/usr/bin/env bash
# Arona local build script.
#
# Steps:
#   1. Install npm dependencies with `npm ci --legacy-peer-deps` when node_modules is missing,
#      package-lock.json is newer than the installed lock state, or --npm-ci is passed
#      (npm 9.2 requires --legacy-peer-deps; see README "Requirements").
#   2. Compile TypeScript control plane: `npm run build` (tsc -> dist/).
#   3. If crates/arona-exec/Cargo.toml exists (unless --skip-rust):
#        cargo build --release --locked --manifest-path crates/arona-exec/Cargo.toml
#      and copy target/release/arona-exec -> dist/bin/arona-exec (chmod 0755).
#   4. Print an artifact summary (sizes, versions) without printing any env/secret values.
#
# Usage: scripts/build.sh [OPTIONS]
#   --skip-rust       Skip building the Rust arona-exec binary.
#   --skip-npm        Skip npm install step (still runs `npm run build`).
#   --npm-ci          Always run `npm ci --legacy-peer-deps` (reinstall from lockfile).
#   --clean           Remove dist/ and crates/arona-exec/target/ before building.
#   --require-rust    Fail if crates/arona-exec/Cargo.toml is missing.
#   -h, --help        Show this help.
#
# Environment:
#   CARGO_TARGET_DIR  Optional cargo target directory override (respected by cargo itself).
#   npm_config_*      Passed through to npm (never set secrets here).
#
# Exit codes: 0 = build OK, 1 = build failure, 2 = usage/environment error.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

SKIP_RUST=0
SKIP_NPM=0
FORCE_NPM_CI=0
CLEAN=0
REQUIRE_RUST=0

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() {
  printf 'build: ERROR: %s\n' "$*" >&2
  exit 2
}

log() {
  printf 'build: %s\n' "$*"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-rust) SKIP_RUST=1; shift ;;
    --skip-npm) SKIP_NPM=1; shift ;;
    --npm-ci) FORCE_NPM_CI=1; shift ;;
    --clean) CLEAN=1; shift ;;
    --require-rust) REQUIRE_RUST=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

cd "$ROOT"

command -v node >/dev/null 2>&1 || die "node not found in PATH (Node >=22.19 required)"
command -v npm >/dev/null 2>&1 || die "npm not found in PATH"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 19 ]; }; then
  die "Node $(node --version) is too old; Node >=22.19.0 is required"
fi

log "root=$ROOT"
log "node=$(node --version) npm=$(npm --version) $(cargo --version 2>/dev/null || echo 'cargo=MISSING')"

if [ "$CLEAN" -eq 1 ]; then
  log "clean: removing dist/ and crates/arona-exec/target/"
  rm -rf dist crates/arona-exec/target
fi

# --- 1. npm install ---
LOCK_HASH_FILE="node_modules/.arona-lock-sha256"
NEED_NPM_CI=0
if [ "$SKIP_NPM" -eq 1 ]; then
  log "npm install skipped (--skip-npm)"
elif [ "$FORCE_NPM_CI" -eq 1 ]; then
  NEED_NPM_CI=1
elif [ ! -d node_modules ] || [ ! -f node_modules/.package-lock.json ]; then
  NEED_NPM_CI=1
else
  current_hash="$(sha256sum package-lock.json | awk '{print $1}')"
  if [ ! -f "$LOCK_HASH_FILE" ] || [ "$(cat "$LOCK_HASH_FILE" 2>/dev/null || true)" != "$current_hash" ]; then
    NEED_NPM_CI=1
  fi
fi

if [ "$NEED_NPM_CI" -eq 1 ]; then
  log "installing dependencies: npm ci --legacy-peer-deps"
  npm ci --legacy-peer-deps
  mkdir -p node_modules
  sha256sum package-lock.json | awk '{print $1}' > "$LOCK_HASH_FILE"
else
  [ "$SKIP_NPM" -eq 1 ] || log "npm dependencies up to date (use --npm-ci to force reinstall)"
fi

# --- 2. TypeScript build ---
[ -x node_modules/.bin/tsc ] || die "node_modules/.bin/tsc missing; run without --skip-npm or run npm ci --legacy-peer-deps"
log "typescript: npm run build (tsc -p tsconfig.json)"
npm run build
[ -f dist/index.js ] || die "build produced no dist/index.js"
TS_FILES="$(find dist -type f | wc -l | tr -d ' ')"
log "typescript: OK (dist/ files=$TS_FILES)"

# --- 3. Rust build ---
CRATE_DIR="crates/arona-exec"
CRATE_MANIFEST="$CRATE_DIR/Cargo.toml"
RUST_BUILT=0
if [ "$SKIP_RUST" -eq 1 ]; then
  log "rust: skipped (--skip-rust)"
elif [ -f "$CRATE_MANIFEST" ]; then
  command -v cargo >/dev/null 2>&1 || die "cargo not found in PATH (needed for $CRATE_MANIFEST)"
  log "rust: cargo build --release --locked --manifest-path $CRATE_MANIFEST"
  cargo build --release --locked --manifest-path "$CRATE_MANIFEST"
  TARGET_DIR="${CARGO_TARGET_DIR:-$CRATE_DIR/target}"
  BIN_SRC="$TARGET_DIR/release/arona-exec"
  [ -f "$BIN_SRC" ] || die "cargo build succeeded but $BIN_SRC is missing"
  mkdir -p dist/bin
  cp -f "$BIN_SRC" dist/bin/arona-exec
  chmod 0755 dist/bin/arona-exec
  RUST_BUILT=1
  log "rust: OK (dist/bin/arona-exec $(stat -c '%s' dist/bin/arona-exec 2>/dev/null || stat -f '%z' dist/bin/arona-exec) bytes)"
else
  if [ "$REQUIRE_RUST" -eq 1 ]; then
    die "crates/arona-exec/Cargo.toml not found (--require-rust)"
  fi
  log "rust: crate not present ($CRATE_MANIFEST missing); skipped"
fi

# --- 4. Summary ---
log "build summary:"
log "  dist/index.js: $([ -f dist/index.js ] && echo OK || echo MISSING)"
log "  dist file count: $(find dist -type f | wc -l | tr -d ' ')"
if [ "$RUST_BUILT" -eq 1 ]; then
  log "  dist/bin/arona-exec: $([ -x dist/bin/arona-exec ] && echo OK || echo MISSING)"
else
  log "  dist/bin/arona-exec: not built"
fi
log "BUILD OK"
