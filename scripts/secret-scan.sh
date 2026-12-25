#!/usr/bin/env bash
# Arona secret & forbidden-content scanner.
#
# Scans:
#   - tracked working tree files (git ls-files) or, when not a git repo, a filtered find();
#   - optionally git history (`git log -p`, author metadata excluded);
#   - optionally an exported container filesystem directory (--docker-export; generic personal-email
#     rule disabled there because Debian/OS copyright files embed upstream author addresses);
#   - optionally an arbitrary text file such as `docker history --no-trunc` output (--scan-file);
#   - `.env.example` placeholder hygiene (sensitive keys must hold placeholders only).
#
# Privacy: findings are printed as LOCATION + RULE NAME only. Matched values are NEVER printed.
#
# Usage: scripts/secret-scan.sh [OPTIONS]
#   --root <dir>              Repo/directory root to scan (default: parent of scripts/).
#   --include-history         Also scan git history of --root (requires git repo with >=1 commit).
#   --no-tree                 Skip the working-tree/directory scan, .env.example check and history;
#                             only --docker-export / --scan-file targets are scanned.
#   --docker-export <dir>     Also scan an exported container filesystem directory.
#   --scan-file <file>        Also scan a single text file (e.g. docker history output).
#   --label <name>            Label prefix for --scan-file findings (default: text-file).
#   --allowlist <file>        Allowlist file (default: <script dir>/secret-scan.allow if present).
#   --no-allowlist            Disable the allowlist.
#   -h, --help                Show this help.
#
# Environment:
#   ARONA_FORBIDDEN_PATTERNS_FILE  Optional file with extra literal forbidden patterns, one per line
#                                  (# comments / blank lines ignored). Reported as custom-1, custom-2, ...
#                                  without echoing the pattern text.
#
# Exit codes: 0 = clean, 1 = findings, 2 = usage / environment error.
#
# Placeholder allowlist (case-insensitive substring/value match, not committed here):
#   replace-with-*, placeholder, *.example.invalid, <...>, ..., redacted, your-*,
#   test-*/fake-*/fixture-*/mock-*/dummy-*/sample-*/synthetic-*/example-*, $VAR,
#   SET/MISSING/UNSET/NONE/EMPTY.
# Literal docker-history/export findings in third-party node_modules or policy docs may be
# allowlisted only via an explicit <path-glob> <rule-glob> entry; never allowlist runtime state.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

ROOT="$DEFAULT_ROOT"
INCLUDE_HISTORY=0
NO_TREE=0
DOCKER_EXPORT=""
SCAN_FILE=""
SCAN_LABEL="text-file"
ALLOWLIST="$SCRIPT_DIR/secret-scan.allow"
USE_ALLOWLIST=1
CUSTOM_FILE="${ARONA_FORBIDDEN_PATTERNS_FILE:-}"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() {
  printf 'secret-scan: ERROR: %s\n' "$*" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --root)
      [ "$#" -ge 2 ] || die "--root requires a directory"
      ROOT="$2"; shift 2 ;;
    --root=*)
      ROOT="${1#--root=}"; shift ;;
    --include-history)
      INCLUDE_HISTORY=1; shift ;;
    --no-tree)
      NO_TREE=1; shift ;;
    --docker-export)
      [ "$#" -ge 2 ] || die "--docker-export requires a directory"
      DOCKER_EXPORT="$2"; shift 2 ;;
    --docker-export=*)
      DOCKER_EXPORT="${1#--docker-export=}"; shift ;;
    --scan-file)
      [ "$#" -ge 2 ] || die "--scan-file requires a file"
      SCAN_FILE="$2"; shift 2 ;;
    --scan-file=*)
      SCAN_FILE="${1#--scan-file=}"; shift ;;
    --label)
      [ "$#" -ge 2 ] || die "--label requires a value"
      SCAN_LABEL="$2"; shift 2 ;;
    --label=*)
      SCAN_LABEL="${1#--label=}"; shift ;;
    --allowlist)
      [ "$#" -ge 2 ] || die "--allowlist requires a file"
      ALLOWLIST="$2"; USE_ALLOWLIST=1; shift 2 ;;
    --allowlist=*)
      ALLOWLIST="${1#--allowlist=}"; USE_ALLOWLIST=1; shift ;;
    --no-allowlist)
      USE_ALLOWLIST=0; shift ;;
    -h|--help)
      usage; exit 0 ;;
    --)
      shift; break ;;
    *)
      die "unknown argument: $1 (try --help)" ;;
  esac
done

[ -d "$ROOT" ] || die "root directory not found: $ROOT"
ROOT="$(cd -- "$ROOT" && pwd)"
[ -z "$DOCKER_EXPORT" ] || [ -d "$DOCKER_EXPORT" ] || die "docker export directory not found: $DOCKER_EXPORT"
[ -z "$SCAN_FILE" ] || [ -f "$SCAN_FILE" ] || die "scan file not found: $SCAN_FILE"
if [ "$USE_ALLOWLIST" -eq 1 ] && [ ! -f "$ALLOWLIST" ]; then
  # Default allowlist is optional; an explicitly passed one must exist.
  case "$ALLOWLIST" in
    "$SCRIPT_DIR/secret-scan.allow") USE_ALLOWLIST=0 ;;
    *) die "allowlist file not found: $ALLOWLIST" ;;
  esac
fi
if [ -n "$CUSTOM_FILE" ] && [ ! -f "$CUSTOM_FILE" ]; then
  die "ARONA_FORBIDDEN_PATTERNS_FILE not found: $CUSTOM_FILE"
fi

# Forbidden historical-data path patterns. Split so this script's own text never contains the
# contiguous literal strings it is designed to detect.
FORB1="/home/cyber/Downloads/"
FORB1="${FORB1}tsec"
FORB2="ARTEX/"
FORB2="${FORB2}data"

AWK_COMMON=$(cat <<'AWK'
function globmatch(pat, s,   rx, i, c) {
  rx = "^"
  for (i = 1; i <= length(pat); i++) {
    c = substr(pat, i, 1)
    if (c == "*") rx = rx ".*"
    else if (c == "?") rx = rx "."
    else if (index(".[](){}+^$|\\", c) > 0) rx = rx "\\" c
    else rx = rx c
  }
  rx = rx "$"
  return s ~ rx
}
function add_regex(name, pat, kind) {
  NRULES++
  r_name[NRULES] = name; r_pat[NRULES] = pat; r_kind[NRULES] = kind; r_lit[NRULES] = ""
}
function add_literal(name, lit) {
  NRULES++
  r_name[NRULES] = name; r_pat[NRULES] = ""; r_kind[NRULES] = "literal"; r_lit[NRULES] = lit
}
function load_allowlist(file,   line, n, p, r) {
  while ((getline line < file) > 0) {
    sub(/\r$/, "", line)
    if (line ~ /^[ \t]*(#|$)/) continue
    n = split(line, p, /[ \t]+/)
    if (n >= 2) { NALLOW++; a_path[NALLOW] = p[1]; a_rule[NALLOW] = p[2] }
  }
  close(file)
}
function load_custom(file,   line) {
  while ((getline line < file) > 0) {
    sub(/\r$/, "", line)
    if (line ~ /^[ \t]*(#|$)/) continue
    NCUSTOM++
    c_pat[NCUSTOM] = line
  }
  close(file)
}
function is_allowed(path, rule,   i) {
  for (i = 1; i <= NALLOW; i++) {
    if (globmatch(a_path[i], path) && globmatch(a_rule[i], rule)) return 1
  }
  return 0
}
function placeholderish(v,   lv) {
  lv = tolower(v)
  if (lv == "" ) return 1
  if (lv ~ /replace-with/) return 1
  if (lv ~ /placeholder/) return 1
  if (lv ~ /example\.invalid/) return 1
  if (lv ~ /redacted/) return 1
  if (lv ~ /^</) return 1
  if (lv ~ /\.\.\.$/) return 1
  if (lv ~ /^your[-_]/) return 1
  if (lv ~ /^(test|fake|fixture|mock|dummy|sample|synthetic|example)[-_]/) return 1
  if (lv ~ /^\$/) return 1
  if (lv ~ /^(set|missing|unset|none|empty|redacted)$/) return 1
  # Identifier references in code/doc text (an env-style ALL_CAPS symbol, or a code expression
  # like `env.BENCHMARK_TOKEN` / `process.env.LLM_API_KEY`) are not literal secrets.
  if (v ~ /^[A-Z][A-Z0-9_]*$/) return 1
  if (v ~ /^(process\.)?env\.[A-Z][A-Z0-9_]*$/) return 1
  if (v ~ /^[a-z][A-Za-z0-9_]*\.[A-Z][A-Z0-9_]*$/) return 1
  return 0
}
function report(display, lineno, rule,   out, sep, allow_display) {
  if (is_allowed(display, rule)) return
  # History displays are "history:<commit>:<path>": also match allowlist against the path part.
  if (index(display, "history:") == 1) {
    sep = index(substr(display, 9), ":")
    if (sep > 0) {
      allow_display = substr(display, 9 + sep)
      if (is_allowed(allow_display, rule)) return
    }
  }
  FOUND++
  if (lineno > 0) printf "%s:%d [%s]\n", display, lineno, rule
  else printf "%s [%s]\n", display, rule
}
function scan_line(line, display, lineno,   i, kind, m, val, hit, pfx, tok) {
  for (i = 1; i <= NRULES; i++) {
    kind = r_kind[i]
    if (kind == "literal") {
      hit = 0
      if (r_lit[i] != "" && index(line, r_lit[i]) > 0) hit = 1
      if (hit) report(display, lineno, r_name[i])
      continue
    }
    hit = 0
    val = ""
    if (r_kind[i] == "email" && emailflag == 0) continue
    if (match(line, r_pat[i])) {
      m = substr(line, RSTART, RLENGTH)
      if (kind == "assign") {
        pfx = m
        sub(/^[^:=]*[:=][ \t]*["'\'']?/, "", pfx)
        val = pfx
        if (!placeholderish(val)) hit = 1
      } else if (kind == "token") {
        tok = m
        sub(/^[^A-Za-z0-9]+/, "", tok)
        if (!placeholderish(tok) && !placeholderish(m)) hit = 1
      } else {
        hit = 1
      }
    }
    if (hit) report(display, lineno, r_name[i])
  }
  for (i = 1; i <= NCUSTOM; i++) {
    if (c_pat[i] != "" && index(line, c_pat[i]) > 0) report(display, lineno, "custom-" i)
  }
}
BEGIN {
  NRULES = 0; NALLOW = 0; NCUSTOM = 0; FOUND = 0
  add_regex("token-sk-ant", "sk-ant-[A-Za-z0-9_-]{8,}", "token")
  add_regex("token-sk", "(^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}", "token")
  add_regex("token-github", "gh[pousr]_[A-Za-z0-9]{20,}", "token")
  add_regex("token-aws-akia", "AKIA[0-9A-Z]{16}", "token")
  add_regex("private-key-pem", "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", "token")
  add_regex("assign-benchmark-token", "BENCHMARK_TOKEN[ \t]*[:=][ \t]*[\"']?[A-Za-z0-9._~+/=-]{8,}", "assign")
  add_regex("assign-llm-api-key", "LLM_API_KEY[ \t]*[:=][ \t]*[\"']?[A-Za-z0-9._~+/=-]{8,}", "assign")
  add_regex("bearer-token", "Bearer[ \t]+[A-Za-z0-9._~+/=-]{12,}", "token")
  add_regex("personal-email", "[A-Za-z0-9._%+-]+@(gmail|outlook|hotmail|yahoo|qq|163|126)\\.[A-Za-z]{2,}", "email")
  add_literal("forbidden-path-1", forb1)
  add_literal("forbidden-path-2", forb2)
  if (allowfile != "") load_allowlist(allowfile)
  if (customfile != "") load_custom(customfile)
}
AWK
)

AWK_FILES="$AWK_COMMON"'
FNR == 1 {
  p = FILENAME
  if (strip != "" && index(p, strip) == 1) p = substr(p, length(strip) + 1)
  sub(/^\.\//, "", p)
  cur_display = (label != "" ? label ":" p : p)
}
{ scan_line($0, cur_display, FNR) }
END { if (FOUND > 0) exit 1 }
'

AWK_HISTORY="$AWK_COMMON"'
/^commit [0-9a-f]+$/ { commit = $2; path = ""; next }
/^--- a\// { path = substr($0, 7); next }
/^\+\+\+ b\// { path = substr($0, 7); next }
/^--- \/dev\/null/ { next }
/^\+\+\+ \/dev\/null/ { next }
/^[+-]/ && !/^(---|\+\+\+)/ {
  if (path == "" || commit == "") next
  scan_line(substr($0, 2), "history:" commit ":" path, 0)
}
END { if (FOUND > 0) exit 1 }
'

AWK_ENV="$AWK_COMMON"'
{
  line = $0
  sub(/\r$/, "", line)
  if (line ~ /^[ \t]*(#|$)/) next
  if (match(line, /^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/)) {
    rest = substr(line, RSTART, RLENGTH)
    eq = index(rest, "=")
    key = substr(rest, 1, eq - 1)
    gsub(/^[ \t]*(export[ \t]+)?/, "", key)
    gsub(/[ \t]+$/, "", key)
    val = substr(line, RSTART + RLENGTH)
    sub(/^[ \t]*/, "", val)
    sub(/[ \t]+$/, "", val)
    gsub(/^["\047]|["\047]$/, "", val)
    if (key ~ /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)$/) {
      if (val == "" || !placeholderish(val)) report(envlabel, FNR, "env-example-placeholder")
    } else if (key ~ /(BASE_URL|_URL)$/) {
      if (val != "" && !(tolower(val) ~ /example\.invalid|replace-with|placeholder/)) report(envlabel, FNR, "env-example-url")
    }
  }
}
END { if (FOUND > 0) exit 1 }
'

ALLOW_ARGS=()
if [ "$USE_ALLOWLIST" -eq 1 ]; then ALLOW_ARGS=(-v "allowfile=$ALLOWLIST"); fi
CUSTOM_ARGS=()
PREFILTER=1
if [ -n "$CUSTOM_FILE" ]; then CUSTOM_ARGS=(-v "customfile=$CUSTOM_FILE"); PREFILTER=0; fi

FINDINGS=0
SCANNED=0
MODE_NOTES=()

run_awk() { # runs an awk command; returns 0 clean, 1 findings; other -> error
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -eq 1 ]; then FINDINGS=$((FINDINGS + 1)); return 0; fi
  if [ "$rc" -ne 0 ]; then die "scanner awk exited with status $rc"; fi
  return 0
}

scan_text_files() { # args: strip-prefix label; then absolute file paths
  local strip="$1" label="$2"; shift 2
  [ "$#" -gt 0 ] || return 0
  local -a text_files=()
  local f
  # Fast fixed-string prefilter: only files containing at least one candidate marker need awk.
  # Every rule's trigger substring is listed (the personal-email '@' only when the email rule is
  # enabled). Custom patterns/file scanning bypass the prefilter (PRE=0) so nothing is missed.
  local -a pf_args=(-e '-----BEGIN' -e 'sk-' -e 'ghp_' -e 'gho_' -e 'ghu_' -e 'ghs_' -e 'ghr_' -e 'AKIA' -e 'BENCHMARK_TOKEN' -e 'LLM_API_KEY' -e 'OPENAI_API_KEY' -e 'Bearer' -e 'bearer' -e 'api_key' -e 'api-key' -e 'apiKey' -e "$FORB1" -e "$FORB2")
  if [ "${EMAIL_FLAG:-1}" != "0" ]; then pf_args+=(-e '@'); fi
  if [ "$PREFILTER" -eq 1 ]; then
    while IFS= read -r -d '' f; do
      text_files+=("$f")
    done < <(printf '%s\0' "$@" | xargs -0 -r grep -IlZF "${pf_args[@]}" 2>/dev/null || true)
  else
    while IFS= read -r -d '' f; do
      text_files+=("$f")
    done < <(printf '%s\0' "$@" | xargs -0 -r grep -IlZ '' 2>/dev/null || true)
  fi
  SCANNED=$((SCANNED + ${#text_files[@]}))
  # Scan in batches so very large filesystems (container exports) never exceed ARG_MAX.
  local batch_size=256 i start end n
  n=${#text_files[@]}
  i=0
  while [ "$i" -lt "$n" ]; do
    start=$i
    end=$((i + batch_size))
    local -a batch=("${text_files[@]:start:batch_size}")
    run_awk awk "${ALLOW_ARGS[@]}" "${CUSTOM_ARGS[@]}" -v "forb1=$FORB1" -v "forb2=$FORB2" -v "label=$label" -v "strip=$strip" -v "emailflag=${EMAIL_FLAG:-1}" "$AWK_FILES" "${batch[@]}"
    i=$end
  done
}

IS_GIT=0
TOPLEVEL=""
if TOPLEVEL="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null)"; then
  TOPLEVEL="$(cd -- "$TOPLEVEL" && pwd)"
fi

# --- 1. Working tree / directory scan ---
if [ "$NO_TREE" -eq 1 ]; then
  MODE_NOTES+=("working-tree=skipped")
elif [ -n "$TOPLEVEL" ] && [ "$TOPLEVEL" = "$ROOT" ]; then
  IS_GIT=1
  MODE_NOTES+=("working-tree=git-tracked")
  TREE_FILES=()
  while IFS= read -r -d '' f; do TREE_FILES+=("$ROOT/$f"); done < <(git -C "$ROOT" ls-files -z)
  scan_text_files "$ROOT/" "" "${TREE_FILES[@]}"
  # tracked .env* files other than .env.example are always findings
  for f in "${TREE_FILES[@]}"; do
    rel="${f#"$ROOT"/}"
    case "$(basename -- "$f")" in
      .env|.env.*)
        case "$rel" in
          .env.example) ;;
          *) FINDINGS=$((FINDINGS + 1)); printf '%s [env-file-tracked]\n' "$rel" ;;
        esac ;;
    esac
  done
else
  MODE_NOTES+=("working-tree=find")
  TREE_FILES=()
  while IFS= read -r -d '' f; do TREE_FILES+=("$f"); done < <(
    find "$ROOT" \( -name node_modules -o -name .git -o -name dist -o -name target -o -name release -o -name .workpile -o -name .tmp -o -name .scratch -o -name coverage \) -prune -o -type f -print0
  )
  scan_text_files "$ROOT/" "" "${TREE_FILES[@]}"
fi

# --- 2. .env.example placeholder hygiene ---
if [ "$NO_TREE" -eq 1 ]; then
  :
elif [ -f "$ROOT/.env.example" ]; then
  run_awk awk "${ALLOW_ARGS[@]}" "${CUSTOM_ARGS[@]}" -v "forb1=$FORB1" -v "forb2=$FORB2" -v "label=" -v "envlabel=.env.example" -v "envfile=$ROOT/.env.example" "$AWK_ENV" "$ROOT/.env.example"
  MODE_NOTES+=("env-example=checked")
else
  MODE_NOTES+=("env-example=absent")
fi

# --- 3. Git history scan ---
if [ "$NO_TREE" -eq 1 ] && [ "$INCLUDE_HISTORY" -eq 1 ]; then
  die "--no-tree cannot be combined with --include-history"
fi
if [ "$INCLUDE_HISTORY" -eq 1 ]; then
  if [ "$IS_GIT" -ne 1 ]; then
    die "--include-history requires --root to be the top-level of a git repository (or pass the repo root)"
  fi
  if ! git -C "$ROOT" rev-parse --verify HEAD >/dev/null 2>&1; then
    MODE_NOTES+=("history=empty-repo-skipped")
  else
    MODE_NOTES+=("history=git-log-p")
    SCANNED=$((SCANNED + 1))
    run_awk bash -c 'git -C "$1" log -p --format="commit %H" --full-history -- . | awk "${@:2}"' _ "$ROOT" \
      "${ALLOW_ARGS[@]}" "${CUSTOM_ARGS[@]}" -v "forb1=$FORB1" -v "forb2=$FORB2" -v "label=" "$AWK_HISTORY"
  fi
fi

# --- 4. Docker export directory scan ---
if [ -n "$DOCKER_EXPORT" ]; then
  EXPORT_ABS="$(cd -- "$DOCKER_EXPORT" && pwd)"
  MODE_NOTES+=("docker-export=$EXPORT_ABS")
  EXPORT_FILES=()
  while IFS= read -r -d '' f; do EXPORT_FILES+=("$f"); done < <(find "$EXPORT_ABS" -type f -print0)
  # Third-party OS packages legitimately embed upstream author emails in copyright/docs, so the
  # generic personal-email rule is disabled for container filesystem exports; use
  # ARONA_FORBIDDEN_PATTERNS_FILE for specific addresses if required.
  EMAIL_FLAG=0 scan_text_files "$EXPORT_ABS/" "docker-export" "${EXPORT_FILES[@]}"
  # .env files (other than the placeholder template) must never be present in an image export
  while IFS= read -r -d '' f; do
    rel="${f#"$EXPORT_ABS"/}"
    case "$(basename -- "$f")" in
      .env|.env.*)
        case "$rel" in
          .env.example|*/.env.example) ;;
          *) FINDINGS=$((FINDINGS + 1)); printf 'docker-export:%s [env-file]\n' "$rel" ;;
        esac ;;
    esac
  done < <(find "$EXPORT_ABS" -type f \( -name '.env' -o -name '.env.*' \) -print0)
fi

# --- 5. Arbitrary text file scan (e.g. docker history output) ---
if [ -n "$SCAN_FILE" ]; then
  MODE_NOTES+=("scan-file=$SCAN_FILE")
  SCANNED=$((SCANNED + 1))
  run_awk awk "${ALLOW_ARGS[@]}" "${CUSTOM_ARGS[@]}" -v "forb1=$FORB1" -v "forb2=$FORB2" -v "label=$SCAN_LABEL" -v "strip=" "$AWK_FILES" "$SCAN_FILE"
fi

printf 'secret-scan: root=%s modes=[%s] files-scanned=%d allowlist=%s\n' \
  "$ROOT" "$(IFS=,; echo "${MODE_NOTES[*]}")" "$SCANNED" "$([ "$USE_ALLOWLIST" -eq 1 ] && echo "$ALLOWLIST" || echo disabled)"

if [ "$FINDINGS" -gt 0 ]; then
  printf 'secret-scan: FAIL (%d finding batch(es); locations printed above, matched values are never shown)\n' "$FINDINGS" >&2
  exit 1
fi
printf 'secret-scan: PASS (0 findings; matched values are never printed)\n'
exit 0
