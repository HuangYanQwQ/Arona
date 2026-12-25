#!/usr/bin/env bash
# arona-exec integration tests (docs/CONTRACTS.md §5).
#
# Run as root inside a container (full UID-drop coverage):
#   docker run --rm -v "$PWD":/w -w /w debian:bookworm-slim bash crates/arona-exec/tests/integration.sh
# Run unprivileged on the host (dev mode: uid == euid; drop-specific checks skipped):
#   crates/arona-exec/tests/integration.sh
#
# Exit 0 = all executed checks passed; prints PASS/FAIL/SKIP per check.

set -u
BIN="${ARONA_EXEC_BIN:-$(cd "$(dirname "$0")/.." && pwd)/target/release/arona-exec}"
if [ ! -x "$BIN" ]; then
  # fall back to debug build
  BIN="$(cd "$(dirname "$0")/.." && pwd)/target/debug/arona-exec"
fi
if [ ! -x "$BIN" ]; then
  echo "FATAL: arona-exec binary not found (build with cargo build --release)" >&2
  exit 2
fi
echo "arona-exec: $BIN"
EUID_NOW="$(id -u)"
EGID_NOW="$(id -g)"
IS_ROOT=0
[ "$EUID_NOW" = "0" ] && IS_ROOT=1
echo "running as euid=$EUID_NOW egid=$EGID_NOW root=$IS_ROOT"

PASS=0
FAIL=0
SKIP=0
pass() { PASS=$((PASS+1)); echo "PASS: $1"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL: $1" >&2; }
skip() { SKIP=$((SKIP+1)); echo "SKIP: $1"; }

TMPROOT="$(mktemp -d /tmp/arona-exec-it.XXXXXX)"
chmod 755 "$TMPROOT"
cleanup() {
  # Kill any stray test children before removing.
  rm -rf "$TMPROOT" 2>/dev/null || true
}
trap cleanup EXIT

# Workspace layout: root must be traversable by tool UID; scratch owned by tool UID in root mode.
WS="$TMPROOT/ws"
mkdir -p "$WS/scratch" "$WS/home" "$WS/tmp"
OUTDIR="$TMPROOT/logs"
mkdir -p "$OUTDIR"
chmod 700 "$OUTDIR"
TOOL_UID=20001
TOOL_GID=20001
if [ "$IS_ROOT" = "1" ]; then
  chmod 755 "$TMPROOT"
  chmod 755 "$WS"
  for d in scratch home tmp; do
    chown "$TOOL_UID:$TOOL_GID" "$WS/$d"
    chmod 755 "$WS/$d"
  done
  RUN_UID="$TOOL_UID"
  RUN_GID="$TOOL_GID"
else
  RUN_UID="$EUID_NOW"
  RUN_GID="$EGID_NOW"
fi

# jq is not guaranteed present; use a tiny python3 or grep-free JSON field extractor.
# Python3 exists in bookworm-slim? No (slim lacks python3). Use node? Not in bookworm-slim.
# Implement a minimal field extractor with sed/grep for simple flat fields; for nested checks
# fall back to saving the JSON and using grep -o.
json_has() { # file pattern
  grep -q -- "$2" "$1"
}
json_field() { # file key (string value for "key":"..." or number/bool/null for "key":...)
  local key="$1" file="$2"
  if grep -q "\"$key\":\"[^\"]*\"" "$file"; then
    sed -n "s/.*\"$key\":\"\([^\"]*\)\".*/\1/p" "$file" | head -1
  elif grep -q "\"$key\":null" "$file"; then
    echo "null"
  elif grep -q "\"$key\":true" "$file"; then
    echo "true"
  elif grep -q "\"$key\":false" "$file"; then
    echo "false"
  else
    sed -n "s/.*\"$key\":\([0-9-][0-9]*\).*/\1/p" "$file" | head -1
  fi
}

# Write a request JSON to a file. Args: out_file uid gid cwd ws argv_json env_json timeout maxOut maxFile outdir rlimits_json
mkreq() {
  local out="$1" uid="$2" gid="$3" cwd="$4" ws="$5" argv="$6" env="$7" timeout="$8" maxout="$9" maxfile="${10}" outdir="${11}" rlimits="${12}"
  {
    printf '{'
    printf '"schemaVersion":1,'
    printf '"requestId":"it-%s-%s",' "$$" "$RANDOM"
    printf '"challengeId":"ch-it",'
    printf '"uid":%s,"gid":%s,' "$uid" "$gid"
    printf '"cwd":"%s","workspaceRoot":"%s",' "$cwd" "$ws"
    printf '"argv":%s,"env":%s,' "$argv" "$env"
    printf '"timeoutMs":%s,"maxOutputBytes":%s,"maxFileBytes":%s' "$timeout" "$maxout" "$maxfile"
    if [ -n "$outdir" ]; then printf ',"outputDir":"%s"' "$outdir"; fi
    printf ',"graceMs":300'
    if [ -n "$rlimits" ]; then printf ',"rlimits":%s' "$rlimits"; fi
    printf '}\n'
  } > "$out"
}

# Run arona-exec with request file; capture stdout/stderr/body.
# Sets RC, BODY_FILE, DIAG_FILE, JSON.
run_exec() {
  local reqfile="$1"
  BODY_FILE="$TMPROOT/body.$RANDOM.json"
  DIAG_FILE="$TMPROOT/diag.$RANDOM.txt"
  "$BIN" --json < "$reqfile" > "$BODY_FILE" 2> "$DIAG_FILE"
  RC=$?
  JSON="$BODY_FILE"
}

# ---------------------------------------------------------------------------
echo "== 1. basic command / dev-or-root mode =="
mkreq "$TMPROOT/r1.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","echo hello; echo errline >&2; exit 3"]' '{"PATH":"/usr/local/bin:/usr/bin:/bin","LANG":"C.UTF-8"}' 5000 4096 1048576 "" '{"nofile":256,"fsize":65536}'
run_exec "$TMPROOT/r1.json"
if [ "$RC" = "0" ] && json_has "$JSON" '"ok":false' && [ "$(json_field exitCode "$JSON")" = "3" ] && json_has "$JSON" 'hello' && json_has "$JSON" 'errline'; then
  pass "basic non-zero exit captured (exitCode=3, stdout/stderr captured)"
else
  fail "basic non-zero exit: rc=$RC body=$(cat "$JSON") diag=$(cat "$DIAG_FILE")"
fi

# exit 0 -> ok true
mkreq "$TMPROOT/r1b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","true"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r1b.json"
if [ "$RC" = "0" ] && json_has "$JSON" '"ok":true' && [ "$(json_field exitCode "$JSON")" = "0" ] && [ "$(json_field timedOut "$JSON")" = "false" ]; then
  pass "exit 0 -> ok:true exitCode:0"
else
  fail "exit 0: rc=$RC body=$(cat "$JSON")"
fi

# bare command name resolved via request PATH
mkreq "$TMPROOT/r1c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["echo","bare-path-ok"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r1c.json"
if [ "$RC" = "0" ] && json_has "$JSON" 'bare-path-ok'; then
  pass "bare argv[0] resolves via request PATH (execvp semantics)"
else
  fail "bare argv[0] PATH resolution: rc=$RC body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 2. invalid requests rejected with structured error JSON =="
echo '{"schemaVersion":2,"requestId":"bad-sv"}' > "$TMPROOT/r2.json"
run_exec "$TMPROOT/r2.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "UNSUPPORTED_SCHEMA_VERSION" ]; then
  pass "schemaVersion != 1 rejected (UNSUPPORTED_SCHEMA_VERSION)"
else
  fail "schemaVersion: rc=$RC body=$(cat "$JSON")"
fi

echo '{not json' > "$TMPROOT/r2b.json"
run_exec "$TMPROOT/r2b.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_JSON" ]; then
  pass "invalid JSON rejected (INVALID_JSON)"
else
  fail "invalid JSON: rc=$RC body=$(cat "$JSON")"
fi

# unknown field
mkreq "$TMPROOT/r2c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
sed -i 's/"challengeId":"ch-it",/"challengeId":"ch-it","bogusField":1,/' "$TMPROOT/r2c.json"
run_exec "$TMPROOT/r2c.json"
if [ "$RC" = "2" ] && json_has "$JSON" 'unknown field' && [ "$(json_field requestId "$JSON")" != "" ]; then
  pass "unknown field rejected and requestId echoed"
else
  fail "unknown field: rc=$RC body=$(cat "$JSON")"
fi

# uid 0 rejected (always)
mkreq "$TMPROOT/r2d.json" 0 0 "$WS/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r2d.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_UID" ]; then
  pass "uid 0 rejected with INVALID_UID"
else
  fail "uid 0: rc=$RC body=$(cat "$JSON")"
fi

# empty argv
mkreq "$TMPROOT/r2e.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '[]' '{}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r2e.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_REQUEST" ]; then
  pass "empty argv rejected"
else
  fail "empty argv: rc=$RC body=$(cat "$JSON")"
fi

# relative cwd
mkreq "$TMPROOT/r2f.json" "$RUN_UID" "$RUN_GID" "ws/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r2f.json"
if [ "$RC" = "2" ] && json_has "$JSON" 'absolute path'; then
  pass "relative cwd rejected"
else
  fail "relative cwd: rc=$RC body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 3. env cleared (parent TEST_SECRET must not leak) =="
TEST_SECRET="arona-it-secret-value-$RANDOM"
export TEST_SECRET
mkreq "$TMPROOT/r3.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","env; echo ARONA_CHILD_MARKER=yes"]' '{"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","ARONA_EXPLICIT":"allowed"}' 5000 16384 1048576 "" ""
run_exec "$TMPROOT/r3.json"
if [ "$RC" = "0" ] && ! json_has "$JSON" 'TEST_SECRET' && json_has "$JSON" 'ARONA_EXPLICIT=allowed' && ! grep -q 'TEST_SECRET' "$BODY_FILE"; then
  pass "parent env TEST_SECRET absent; explicit request env present"
else
  fail "env clearing: rc=$RC body=$(cat "$JSON")"
fi
unset TEST_SECRET

# parent /proc/<ppid>/environ should not contain TEST_SECRET either when child is low UID (root mode)
if [ "$IS_ROOT" = "1" ]; then
  # Start a long-ish parent to inspect? Simpler: verify child uid cannot read root executor's /proc environ.
  PARENT_PID=$$
  mkreq "$TMPROOT/r3b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" "[\"/bin/sh\",\"-c\",\"id -u; cat /proc/$PARENT_PID/environ >/dev/null 2>&1; echo read_rc=\$?\"]" '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r3b.json"
  if [ "$RC" = "0" ] && json_has "$JSON" "$RUN_UID" && json_has "$JSON" 'read_rc=1'; then
    pass "low UID cannot read root parent /proc/<pid>/environ"
  else
    fail "root parent environ isolation: expected read_rc=1 for uid $RUN_UID: body=$(cat "$JSON")"
  fi
fi

# ---------------------------------------------------------------------------
echo "== 4. cwd confinement and symlink escape =="
OUTSIDE="$TMPROOT/outside"
mkdir -p "$OUTSIDE"
chmod 755 "$OUTSIDE"
ln -s "$OUTSIDE" "$WS/scratch/escape-link"
mkreq "$TMPROOT/r4.json" "$RUN_UID" "$RUN_GID" "$WS/scratch/escape-link" "$WS" '["/bin/pwd"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r4.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "CWD_OUTSIDE_WORKSPACE" ]; then
  pass "symlink escape cwd rejected (CWD_OUTSIDE_WORKSPACE)"
else
  fail "symlink escape: rc=$RC body=$(cat "$JSON")"
fi

# cwd outside without symlink
mkreq "$TMPROOT/r4b.json" "$RUN_UID" "$RUN_GID" "$OUTSIDE" "$WS" '["/bin/pwd"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r4b.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "CWD_OUTSIDE_WORKSPACE" ]; then
  pass "absolute cwd outside workspace rejected"
else
  fail "cwd outside: rc=$RC body=$(cat "$JSON")"
fi

# internal symlink to subdir inside workspace allowed
mkdir -p "$WS/scratch/sub"
ln -s "$WS/scratch/sub" "$WS/scratch/inlink"
mkreq "$TMPROOT/r4c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch/inlink" "$WS" '["/bin/pwd"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r4c.json"
if [ "$RC" = "0" ] && json_has "$JSON" "$WS/scratch/sub"; then
  pass "cwd symlink resolving inside workspace allowed"
else
  fail "internal symlink: rc=$RC body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 5. timeout kills process group including grandchildren =="
# Child script starts a background grandchild and trap-ignores SIGTERM (requires SIGKILL escalation).
# Number of grandchildren = 2; both sleep long with a unique marker in argv.
MARK="arona-it-grandchild-$RANDOM"
CATPID_FILE="$TMPROOT/gc.pids"
# The child writes grandchild PIDs to the workspace file (owned by tool uid) so the test can verify later.
CHILD_SCRIPT="trap '' TERM; sleep 300 & echo \$! > $WS/scratch/$MARK.pid; sh -c 'sleep 301' & echo \$! >> $WS/scratch/$MARK.pid; echo started; wait"
mkreq "$TMPROOT/r5.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" "[\"/bin/sh\",\"-c\",\"$CHILD_SCRIPT\"]" '{"PATH":"/usr/bin:/bin"}' 700 4096 1048576 "" ""
T0=$(date +%s%N)
run_exec "$TMPROOT/r5.json"
T1=$(date +%s%N)
ELAPSED_MS=$(( (T1 - T0) / 1000000 ))
if [ "$RC" = "0" ] && [ "$(json_field timedOut "$JSON")" = "true" ] && [ "$(json_field errorCode "$JSON")" = "EXEC_TIMEOUT" ] && [ "$ELAPSED_MS" -lt 5000 ]; then
  # Verify grandchildren are gone (they ignored SIGTERM; must have been SIGKILLed with the group).
  sleep 0.3
  ALIVE=0
  if [ -f "$WS/scratch/$MARK.pid" ]; then
    while read -r gp; do
      [ -z "$gp" ] && continue
      if kill -0 "$gp" 2>/dev/null; then ALIVE=$((ALIVE+1)); fi
    done < "$WS/scratch/$MARK.pid"
  fi
  GP_COUNT=0
  [ -f "$WS/scratch/$MARK.pid" ] && GP_COUNT=$(wc -l < "$WS/scratch/$MARK.pid")
  if [ "$ALIVE" = "0" ] && [ "$GP_COUNT" -ge 1 ]; then
    pass "timeout after ${ELAPSED_MS}ms; timedOut=true; all $GP_COUNT grandchildren in group killed (SIGTERM-ignoring)"
  else
    fail "timeout grandchild leak: alive=$ALIVE count=$GP_COUNT body=$(cat "$JSON")"
  fi
else
  fail "timeout: rc=$RC timedOut=$(json_field timedOut "$JSON") errorCode=$(json_field errorCode "$JSON") elapsed=${ELAPSED_MS}ms body=$(cat "$JSON")"
fi

# SIGTERM to parent forwards to child group and exits with PARENT_SIGNAL
PARENT_OUT="$TMPROOT/r5b.json"
mkreq "$PARENT_OUT" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","trap \"\" TERM; echo parent-child-started; sleep 300 & echo $! > '"$WS"'/scratch/parentsig.pid; wait"]' '{"PATH":"/usr/bin:/bin"}' 30000 4096 1048576 "" ""
rm -f "$WS/scratch/parentsig.pid"
"$BIN" --json < "$PARENT_OUT" > "$TMPROOT/r5b.out" 2> "$TMPROOT/r5b.diag" &
BINPID=$!
sleep 0.5
kill -TERM "$BINPID" 2>/dev/null
WAIT_DEADLINE=$(( $(date +%s) + 10 ))
while kill -0 "$BINPID" 2>/dev/null && [ "$(date +%s)" -lt "$WAIT_DEADLINE" ]; do sleep 0.1; done
if kill -0 "$BINPID" 2>/dev/null; then
  kill -KILL "$BINPID" 2>/dev/null
  fail "parent SIGTERM forwarding: binary did not exit within 10s"
else
  wait "$BINPID" 2>/dev/null; PRC=$?
  if [ "$PRC" = "0" ] && json_has "$TMPROOT/r5b.out" '"errorCode":"PARENT_SIGNAL"' && json_has "$TMPROOT/r5b.out" '"timedOut":false'; then
    sleep 0.2
    ALIVE=0
    if [ -f "$WS/scratch/parentsig.pid" ]; then
      gp=$(cat "$WS/scratch/parentsig.pid")
      kill -0 "$gp" 2>/dev/null && ALIVE=1
    fi
    if [ "$ALIVE" = "0" ]; then
      pass "SIGTERM to parent forwards to child group (PARENT_SIGNAL), grandchild killed"
    else
      fail "SIGTERM to parent: grandchild survived"
    fi
  else
    fail "SIGTERM to parent: rc=$PRC body=$(cat "$TMPROOT/r5b.out")"
  fi
fi

# ---------------------------------------------------------------------------
echo "== 6. output flood is capped and process finishes =="
mkreq "$TMPROOT/r6.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","yes flood-line-0123456789 | head -c 10485760"]' '{"PATH":"/usr/bin:/bin"}' 15000 4096 1048576 "" ""
run_exec "$TMPROOT/r6.json"
if [ "$RC" = "0" ] && [ "$(json_field stdoutTruncated "$JSON")" = "true" ] && [ "$(json_field exitCode "$JSON")" = "0" ] && [ -n "$(json_field stdoutBytes "$JSON")" ] && [ "$(json_field stdoutBytes "$JSON")" -ge 10485760 ]; then
  # inline stdout field byte length should be <= 4096 (plus JSON escaping margin; plain ASCII => <=4096)
  BYTES_LEN=$(wc -c < "$JSON")
  if [ "$BYTES_LEN" -lt 16384 ]; then
    pass "10 MiB output flood: capped inline (stdoutTruncated=true, stdoutBytes=$(json_field stdoutBytes "$JSON")), process completed (exit 0), JSON size $BYTES_LEN"
  else
    fail "output flood JSON too large: $BYTES_LEN bytes"
  fi
else
  fail "output flood: rc=$RC body head=$(head -c 600 "$JSON")"
fi

# `yes` piped to head doesn't exist as standalone; direct `yes` under timeout with cap:
mkreq "$TMPROOT/r6b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","yes"]' '{"PATH":"/usr/bin:/bin"}' 800 4096 1048576 "" ""
run_exec "$TMPROOT/r6b.json"
if [ "$RC" = "0" ] && [ "$(json_field timedOut "$JSON")" = "true" ] && [ "$(json_field stdoutTruncated "$JSON")" = "true" ]; then
  pass "unbounded yes: capped + timed out cleanly (timedOut=true, truncated=true)"
else
  fail "unbounded yes: rc=$RC body=head $(head -c 400 "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 7. RLIMIT_FSIZE enforced =="
mkreq "$TMPROOT/r7.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","dd if=/dev/zero of=big.bin bs=1024 count=2048 2>/dev/null; echo after_dd; stat -c %s big.bin 2>/dev/null || echo nofile"]' '{"PATH":"/usr/bin:/bin"}' 8000 4096 1048576 "" '{"fsize":65536,"nofile":256}'
run_exec "$TMPROOT/r7.json"
FILE_SIZE=""
if [ -f "$WS/scratch/big.bin" ]; then FILE_SIZE=$(stat -c %s "$WS/scratch/big.bin" 2>/dev/null || echo "?"); else FILE_SIZE="missing"; fi
if [ "$RC" = "0" ] && [ "$FILE_SIZE" != "missing" ] && [ "$FILE_SIZE" -le 65536 ]; then
  pass "RLIMIT_FSIZE=65536 enforced: attempted 2MiB write produced $FILE_SIZE bytes (SIGXFSZ)"
else
  fail "RLIMIT_FSIZE: rc=$RC size=$FILE_SIZE body=$(cat "$JSON")"
fi
rm -f "$WS/scratch/big.bin"

# RLIMIT_NOFILE enforced: opening more fds than nofile should fail (ulimit -n inside sh)
mkreq "$TMPROOT/r7b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","ulimit -n"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" '{"nofile":128}'
run_exec "$TMPROOT/r7b.json"
if [ "$RC" = "0" ] && json_has "$JSON" '\"stdout\":\"128' ; then
  pass "RLIMIT_NOFILE=128 reflected in child (ulimit -n = 128)"
else
  fail "RLIMIT_NOFILE: rc=$RC body=$(cat "$JSON")"
fi

# RLIMIT_AS=256 MiB: dash's `ulimit -v` reports KiB (262144); and an awk script that
# tries to build a ~500 MiB string must fail with an allocation error.
mkreq "$TMPROOT/r7c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","ulimit -v; awk \"BEGIN{s=\\\"\\\"; for(i=0;i<50000000;i++) s=s \\\"xxxxxxxxxx\\\"; print length(s)}\" 2>/dev/null; echo rc=$?"]' '{"PATH":"/usr/bin:/bin"}' 30000 4096 1048576 "" '{"as":268435456,"fsize":1048576}'
run_exec "$TMPROOT/r7c.json"
if [ "$RC" = "0" ] && json_has "$JSON" '"stdout":"262144' && ! json_has "$JSON" 'rc=0'; then
  pass "RLIMIT_AS=256MiB enforced (ulimit -v=262144 KiB; 500MiB awk allocation failed)"
else
  fail "RLIMIT_AS: rc=$RC body=$(cat "$JSON")"
fi

# RLIMIT_NPROC (root mode only: in dev mode the current UID already has many processes,
# so a small nproc would make the exec fork itself fail). Tool uid 20001 has no other procs.
if [ "$IS_ROOT" = "1" ]; then
  mkreq "$TMPROOT/r7d.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","for i in 1 2 3; do sleep 0.3 & done; wait; echo spawned_rc=$?"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" '{"nproc":3,"nofile":256}'
  run_exec "$TMPROOT/r7d.json"
  if [ "$RC" = "0" ] && ! json_has "$JSON" 'spawned_rc=0'; then
    pass "RLIMIT_NPROC=3 enforced for tool uid (3 background forks rejected)"
  else
    fail "RLIMIT_NPROC: rc=$RC body=$(cat "$JSON")"
  fi
  mkreq "$TMPROOT/r7e.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","for i in 1 2 3; do sleep 0.2 & done; wait; echo spawned_rc=$?"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" '{"nproc":32,"nofile":256}'
  run_exec "$TMPROOT/r7e.json"
  if [ "$RC" = "0" ] && json_has "$JSON" 'spawned_rc=0'; then
    pass "RLIMIT_NPROC=32 allows 3 forks (control)"
  else
    fail "RLIMIT_NPROC control: rc=$RC body=$(cat "$JSON")"
  fi
else
  skip "RLIMIT_NPROC fork test (root mode only; dev UID has existing processes)"
fi

# CLI usage/version
if "$BIN" --version | grep -q '^arona-exec '; then pass "--version prints arona-exec <ver>"; else fail "--version"; fi
"$BIN" >/dev/null 2>&1; URC=$?
if [ "$URC" = "64" ]; then pass "no arguments -> usage exit 64"; else fail "usage exit=$URC"; fi

# ---------------------------------------------------------------------------
echo "== 8. outputDir artifacts saved 0600 with artifact ids =="
rm -f "$OUTDIR"/*
REDIR_OUT="$WS/scratch/redirect-$$"
mkreq "$TMPROOT/r8.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","printf \"OUTLINE1\\nOUTLINE2\\n\"; printf \"ERRLINE1\\n\" >&2"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "$OUTDIR" ""
REQID=$(sed -n 's/.*"requestId":"\([^"]*\)".*/\1/p' "$TMPROOT/r8.json")
run_exec "$TMPROOT/r8.json"
STDOUT_ART="$OUTDIR/$REQID.stdout"
STDERR_ART="$OUTDIR/$REQID.stderr"
if [ "$RC" = "0" ] && [ -f "$STDOUT_ART" ] && [ -f "$STDERR_ART" ]; then
  MODE_S=$(stat -c %a "$STDOUT_ART")
  MODE_E=$(stat -c %a "$STDERR_ART")
  OWNER_S=$(stat -c %u "$STDOUT_ART")
  if [ "$MODE_S" = "600" ] && [ "$MODE_E" = "600" ] && [ "$OWNER_S" = "$EUID_NOW" ] \
     && grep -q OUTLINE2 "$STDOUT_ART" && grep -q ERRLINE1 "$STDERR_ART" \
     && json_has "$JSON" "\"id\":\"$REQID-stdout\"" && json_has "$JSON" "\"id\":\"$REQID-stderr\"" \
     && json_has "$JSON" "\"stream\":\"stdout\"" && json_has "$JSON" "\"stream\":\"stderr\""; then
    pass "artifacts written to outputDir with mode 0600, owner euid=$OWNER_S, ids and paths returned"
  else
    fail "artifacts: mode=$MODE_S/$MODE_E owner=$OWNER_S body=$(cat "$JSON")"
  fi
else
  fail "artifacts missing: rc=$RC body=$(cat "$JSON")"
fi

# Artifact cap: request maxFileBytes smaller than output
mkreq "$TMPROOT/r8b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","head -c 9000 /dev/zero | tr \"\\0\" A"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 2048 "$OUTDIR" ""
REQID2=$(sed -n 's/.*"requestId":"\([^"]*\)".*/\1/p' "$TMPROOT/r8b.json")
run_exec "$TMPROOT/r8b.json"
ART2="$OUTDIR/$REQID2.stdout"
if [ "$RC" = "0" ] && [ -f "$ART2" ] && [ "$(stat -c %s "$ART2")" = "2048" ] && json_has "$JSON" "$REQID2-stdout" && json_has "$JSON" '"truncated":true'; then
  pass "artifact capped at maxFileBytes=2048 (file=2048 bytes, truncated=true)"
else
  fail "artifact cap: size=$(stat -c %s "$ART2" 2>/dev/null) body=$(cat "$JSON")"
fi

# outputDir must be euid-owned and not group/world-writable
BADOUT="$TMPROOT/badout"
mkdir -p "$BADOUT"; chmod 777 "$BADOUT"
mkreq "$TMPROOT/r8c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/true"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "$BADOUT" ""
run_exec "$TMPROOT/r8c.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_OUTPUT_DIR" ]; then
  pass "world-writable outputDir rejected (INVALID_OUTPUT_DIR)"
else
  fail "bad outputDir: rc=$RC body=$(cat "$JSON")"
fi

# symlink as outputDir rejected (O_NOFOLLOW + canonicalize? canonicalize resolves symlink — check
# permission/ownership semantics instead: symlink to a 777 dir)
ln -s "$BADOUT" "$TMPROOT/outlink"
chmod 700 "$BADOUT"
mkreq "$TMPROOT/r8d.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/true"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "$TMPROOT/outlink" ""
# Note: protocol canonicalizes outputDir, so a symlink to an euid-owned 700 dir resolves and is accepted;
# the open_output_dir O_NOFOLLOW then opens the canonical path. This documents behavior.
run_exec "$TMPROOT/r8d.json"
if [ "$RC" = "0" ]; then
  pass "outputDir symlink to owned 700 dir accepted via canonical path (documented)"
else
  fail "outputDir symlink: rc=$RC body=$(cat "$JSON")"
fi

# artifact symlink target refused at create time (pre-created symlink in outputDir)
REQID3="it-symlink-target-$$"
ln -s /etc/passwd "$OUTDIR/$REQID3.stdout"
{
  printf '{"schemaVersion":1,"requestId":"%s","challengeId":"c","uid":%s,"gid":%s,"cwd":"%s","workspaceRoot":"%s","argv":["/bin/true"],"env":{"PATH":"/usr/bin:/bin"},"timeoutMs":5000,"maxOutputBytes":1024,"maxFileBytes":1048576,"outputDir":"%s"}' \
    "$REQID3" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" "$OUTDIR"
} > "$TMPROOT/r8e.json"
run_exec "$TMPROOT/r8e.json"
if [ "$RC" = "3" ] && [ "$(json_field errorCode "$JSON")" = "ARTIFACT_FAILED" ] && ! grep -q 'root:' /etc/passwd.tmp 2>/dev/null; then
  pass "pre-existing symlink at artifact path refused (ARTIFACT_FAILED, O_NOFOLLOW)"
else
  fail "artifact symlink: rc=$RC body=$(cat "$JSON")"
fi
rm -f "$OUTDIR/$REQID3.stdout"

# ---------------------------------------------------------------------------
echo "== 9. privilege drop / non-root refusal =="
if [ "$IS_ROOT" = "1" ]; then
  # child id must be 20001:20001 and groups empty
  mkreq "$TMPROOT/r9.json" "$TOOL_UID" "$TOOL_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","id -u; id -g; id -G"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9.json"
  if [ "$RC" = "0" ] && json_has "$JSON" "$TOOL_UID" && ! json_has "$JSON" "groups=" && [ "$(json_field ok "$JSON")" = "true" ]; then
    pass "root mode: child uid/gid dropped to $TOOL_UID:$TOOL_GID, ok=true"
  else
    fail "root drop: rc=$RC body=$(cat "$JSON")"
  fi
  # child cannot write outside its scratch (e.g. $TMPROOT/outside)
  mkreq "$TMPROOT/r9b.json" "$TOOL_UID" "$TOOL_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","touch '"$OUTSIDE"'/should-fail 2>/dev/null; echo rc=$?"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9b.json"
  if [ "$RC" = "0" ] && json_has "$JSON" 'rc=1' && [ ! -e "$OUTSIDE/should-fail" ]; then
    pass "dropped UID cannot write to root-owned directory outside workspace"
  else
    fail "drop write boundary: rc=$RC body=$(cat "$JSON") exists=$( [ -e "$OUTSIDE/should-fail" ] && echo yes || echo no )"
  fi
  # uid below 2000 rejected in root mode
  mkreq "$TMPROOT/r9c.json" 1000 1000 "$WS/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9c.json"
  if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_UID" ]; then
    pass "root mode rejects uid 1000 (< 2000) with INVALID_UID"
  else
    fail "root low uid: rc=$RC body=$(cat "$JSON")"
  fi
  # uid == 0 via gid only
  mkreq "$TMPROOT/r9d.json" "$TOOL_UID" 0 "$WS/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9d.json"
  if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_GID" ]; then
    pass "root mode rejects gid 0 with INVALID_GID"
  else
    fail "root gid0: rc=$RC body=$(cat "$JSON")"
  fi
else
  # Unprivileged dev: request different uid -> PRIVILEGE_INSUFFICIENT; never silently run
  mkreq "$TMPROOT/r9.json" 20001 20001 "$WS/scratch" "$WS" '["/bin/sh","-c","id -u"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9.json"
  if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "PRIVILEGE_INSUFFICIENT" ] && [ "$(json_field ok "$JSON")" = "false" ]; then
    pass "non-root: foreign uid 20001 refused with PRIVILEGE_INSUFFICIENT (no silent run)"
  else
    fail "non-root foreign uid: rc=$RC body=$(cat "$JSON")"
  fi
  mkreq "$TMPROOT/r9b.json" 0 0 "$WS/scratch" "$WS" '["/bin/true"]' '{}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9b.json"
  if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_UID" ]; then
    pass "non-root: uid 0 rejected INVALID_UID"
  else
    fail "non-root uid0: rc=$RC body=$(cat "$JSON")"
  fi
  # dev-mode child uid equals current euid
  mkreq "$TMPROOT/r9c.json" "$EUID_NOW" "$EGID_NOW" "$WS/scratch" "$WS" '["/bin/sh","-c","id -u; id -g"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
  run_exec "$TMPROOT/r9c.json"
  if [ "$RC" = "0" ] && json_has "$JSON" "$EUID_NOW" && json_has "$JSON" "$EGID_NOW"; then
    pass "dev mode: child runs as euid=$EUID_NOW egid=$EGID_NOW"
  else
    fail "dev mode identity: rc=$RC body=$(cat "$JSON")"
  fi
fi

# ---------------------------------------------------------------------------
echo "== 10. exec failure cases =="
# nonexistent absolute path -> EXEC_FAILED non-zero exit code 3
mkreq "$TMPROOT/r10.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/nonexistent/binary-xyz"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r10.json"
if [ "$RC" = "3" ] && [ "$(json_field errorCode "$JSON")" = "EXEC_FAILED" ] && [ "$(json_field signal "$JSON")" = "null" ]; then
  pass "nonexistent absolute argv[0] -> exit 3 EXEC_FAILED (not silent root/env fallback)"
else
  fail "nonexistent exec: rc=$RC body=$(cat "$JSON")"
fi

# bare nonexistent command -> EXEC_FAILED
mkreq "$TMPROOT/r10b.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["no-such-command-xyz"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r10b.json"
if [ "$RC" = "3" ] && [ "$(json_field errorCode "$JSON")" = "EXEC_FAILED" ]; then
  pass "nonexistent bare argv[0] -> EXEC_FAILED"
else
  fail "nonexistent bare exec: rc=$RC body=$(cat "$JSON")"
fi

# nonexecutable file
printf '#!/bin/sh\necho hi\n' > "$WS/scratch/noexec.sh"
chmod 644 "$WS/scratch/noexec.sh"
mkreq "$TMPROOT/r10c.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" "[\"$WS/scratch/noexec.sh\"]" '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r10c.json"
if [ "$RC" = "3" ] && [ "$(json_field errorCode "$JSON")" = "EXEC_FAILED" ]; then
  pass "non-executable argv[0] -> EXEC_FAILED"
else
  fail "noexec: rc=$RC body=$(cat "$JSON")"
fi

# cwd removed after validation? Hard to race; skip.
# relative argv[0] with slash rejected at validation
mkreq "$TMPROOT/r10d.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["./script.sh"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r10d.json"
if [ "$RC" = "2" ] && [ "$(json_field errorCode "$JSON")" = "INVALID_REQUEST" ]; then
  pass "relative argv[0] with slash rejected at validation"
else
  fail "relative argv0: rc=$RC body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 11. SIGKILL escalation after grace when child ignores SIGTERM =="
# trap '' TERM + graceMs 300 -> should die by SIGKILL shortly after 300ms+timeout
mkreq_stubborn() {
  printf '{"schemaVersion":1,"requestId":"it-stubborn-%s","challengeId":"c","uid":%s,"gid":%s,"cwd":"%s","workspaceRoot":"%s","argv":["/bin/sh","-c","trap \\"\\" TERM; echo ready; sleep 300"],"env":{"PATH":"/usr/bin:/bin"},"timeoutMs":500,"maxOutputBytes":1024,"maxFileBytes":1048576,"graceMs":300}' \
    "$RANDOM" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" > "$TMPROOT/r11.json"
}
mkreq_stubborn
T0=$(date +%s%N)
run_exec "$TMPROOT/r11.json"
T1=$(date +%s%N)
ELAPSED_MS=$(( (T1 - T0) / 1000000 ))
if [ "$RC" = "0" ] && [ "$(json_field timedOut "$JSON")" = "true" ] && [ "$(json_field signal "$JSON")" = "SIGKILL" ] && [ "$ELAPSED_MS" -ge 750 ] && [ "$ELAPSED_MS" -lt 5000 ]; then
  pass "SIGTERM ignored -> escalated to SIGKILL after 300ms grace (signal=SIGKILL, elapsed=${ELAPSED_MS}ms)"
else
  fail "SIGKILL escalation: rc=$RC signal=$(json_field signal "$JSON") elapsed=${ELAPSED_MS}ms body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 12. parent-process background grandchild on normal exit is killed =="
rm -f "$WS/scratch/bg.pid"
mkreq "$TMPROOT/r12.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","sleep 300 & echo $! > '"$WS"'/scratch/bg.pid; echo done"]' '{"PATH":"/usr/bin:/bin"}' 5000 4096 1048576 "" ""
run_exec "$TMPROOT/r12.json"
sleep 0.3
BG_ALIVE=0
if [ -f "$WS/scratch/bg.pid" ]; then
  bgp=$(cat "$WS/scratch/bg.pid")
  kill -0 "$bgp" 2>/dev/null && BG_ALIVE=1
fi
if [ "$RC" = "0" ] && [ "$(json_field exitCode "$JSON")" = "0" ] && [ "$BG_ALIVE" = "0" ]; then
  pass "normal exit: background grandchild in child process group killed (no leak)"
else
  fail "bg grandchild: rc=$RC alive=$BG_ALIVE body=$(cat "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== 13. large output with artifact + non-UTF8 handling =="
mkreq "$TMPROOT/r13.json" "$RUN_UID" "$RUN_GID" "$WS/scratch" "$WS" '["/bin/sh","-c","printf \"abc\\377def\"; printf \"\\n\"; printf \"x%.0s\" $(seq 1 5000)"]' '{"PATH":"/usr/bin:/bin"}' 5000 1024 1048576 "$OUTDIR" ""
REQID4=$(sed -n 's/.*"requestId":"\([^"]*\)".*/\1/p' "$TMPROOT/r13.json")
run_exec "$TMPROOT/r13.json"
if [ "$RC" = "0" ] && json_has "$JSON" '"stdoutTruncated":true' && [ -f "$OUTDIR/$REQID4.stdout" ] && [ "$(stat -c %s "$OUTDIR/$REQID4.stdout")" = "5008" ]; then
  pass "non-UTF8 + large output: valid JSON result, full 5008-byte artifact written"
else
  fail "non-utf8/large: rc=$RC size=$(stat -c %s "$OUTDIR/$REQID4.stdout" 2>/dev/null) body=$(head -c 500 "$JSON")"
fi

# ---------------------------------------------------------------------------
echo "== SUMMARY: pass=$PASS fail=$FAIL skip=$SKIP =="
[ "$FAIL" = "0" ]
