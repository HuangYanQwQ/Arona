#!/usr/bin/env bash
# Arona container image hygiene gate.
#
# Enforces, for a locally built image tag:
#   1. Hard size gate: docker image inspect Size <= 3,221,225,472 bytes (3 GiB). No override flag.
#   2. `docker history --no-trunc` secret scan (via scripts/secret-scan.sh --scan-file).
#   3. Exported root filesystem secret scan (`docker create` + `docker export | tar -x` into a
#      temporary directory, then scripts/secret-scan.sh --docker-export).
#   4. File hygiene: no `.env` files (other than `.env.example`), no shipped source maps, no
#      node_modules build caches, no dev toolchains that are not expected in the runtime image.
#   5. Required runtime binaries present (`docker run --rm <tag>`): arona-exec, bash, curl, jq,
#      nmap, ffuf, nuclei, sqlmap, gcc, python3, gdb, ssh, tmux, ... (core six-domain P0 minimum;
#      add more with --required-bin, e.g. --required-bin kubectl --required-bin aws).
#   6. Prints a PASS/FAIL summary table and exits non-zero on any failed check.
#
# Usage: scripts/image-check.sh [OPTIONS] <image-tag>
#   --repo-root <dir>       Repo root containing scripts/secret-scan.sh (default: parent of scripts/).
#   --skip-binaries         Skip the runtime binary presence check (not recommended).
#   --skip-export           Skip the filesystem export scan (e.g. no disk space for the export).
#   --keep-temp             Keep the temporary export directory for manual inspection.
#   --secret-scan-arg <a>   Extra argument passed to scripts/secret-scan.sh (repeatable).
#   --allowlist <file>      Allowlist passed through to secret-scan.sh.
#   --no-allowlist          Pass --no-allowlist to secret-scan.sh.
#   --required-bin <name>   Extra required binary name (repeatable; e.g. gobuster aws kubectl).
#   -h, --help              Show this help.
#
# Environment:
#   ARONA_IMAGE_MAX_BYTES   NOT overridable. The hard gate is fixed at 3221225472 bytes by contract
#                           (docs/ARCHITECTURE.md §1, docs/IMPLEMENTATION_STATUS.md #20).
#   ARONA_FORBIDDEN_PATTERNS_FILE  Passed through to secret-scan.sh (see its header).
#
# Exit codes: 0 = PASS, 1 = FAIL (one or more checks), 2 = usage/environment error.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MAX_BYTES=3221225472
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
IMAGE=""
SKIP_BINARIES=0
SKIP_EXPORT=0
KEEP_TEMP=0
SCAN_ARGS=()
EXTRA_REQUIRED=()

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() {
  printf 'image-check: ERROR: %s\n' "$*" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo-root)
      [ "$#" -ge 2 ] || die "--repo-root requires a directory"
      REPO_ROOT="$2"; shift 2 ;;
    --repo-root=*)
      REPO_ROOT="${1#--repo-root=}"; shift ;;
    --skip-binaries)
      SKIP_BINARIES=1; shift ;;
    --skip-export)
      SKIP_EXPORT=1; shift ;;
    --keep-temp)
      KEEP_TEMP=1; shift ;;
    --secret-scan-arg)
      [ "$#" -ge 2 ] || die "--secret-scan-arg requires a value"
      SCAN_ARGS+=("$2"); shift 2 ;;
    --allowlist)
      [ "$#" -ge 2 ] || die "--allowlist requires a file"
      SCAN_ARGS+=("--allowlist" "$2"); shift 2 ;;
    --no-allowlist)
      SCAN_ARGS+=("--no-allowlist"); shift ;;
    --required-bin)
      [ "$#" -ge 2 ] || die "--required-bin requires a name"
      EXTRA_REQUIRED+=("$2"); shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    --)
      shift; break ;;
    -*)
      die "unknown option: $1 (try --help)" ;;
    *)
      [ -z "$IMAGE" ] || die "only one image tag may be given"
      IMAGE="$1"; shift ;;
  esac
done

[ -n "$IMAGE" ] || { usage >&2; die "image tag required"; }
[ -d "$REPO_ROOT" ] || die "repo root not found: $REPO_ROOT"
SCAN_SH="$REPO_ROOT/scripts/secret-scan.sh"
[ -f "$SCAN_SH" ] || die "scripts/secret-scan.sh not found under repo root: $REPO_ROOT"
command -v docker >/dev/null 2>&1 || die "docker CLI not found"
docker info >/dev/null 2>&1 || die "Docker daemon not reachable"

mkdir -p "$REPO_ROOT/.tmp"
TMP_BASE="$REPO_ROOT/.tmp/image-check-$$"
mkdir -p "$TMP_BASE"

cleanup() {
  if [ "$KEEP_TEMP" -eq 0 ]; then
    rm -rf "$TMP_BASE" 2>/dev/null || true
  fi
}
trap cleanup EXIT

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
  printf '\n== %s ==\n' "$*"
}

fmt_bytes() { # prints human-readable with exact bytes
  awk -v b="$1" 'BEGIN {
    mib = b / 1048576
    printf "%d bytes (%.1f MiB)", b, mib
  }'
}

# ---------------------------------------------------------------------------
# 0. Basic metadata
# ---------------------------------------------------------------------------
section "0. Image metadata"
IMAGE_ID="$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || true)"
if [ -z "$IMAGE_ID" ]; then
  printf 'image-check: FAIL: image %s not found locally\n' "$IMAGE" >&2
  record "image-present" "FAIL" "docker image inspect failed for $IMAGE"
  exit 1
fi
printf 'image: %s\nid:    %s\n' "$IMAGE" "$IMAGE_ID"

# ---------------------------------------------------------------------------
# 1. Hard size gate
# ---------------------------------------------------------------------------
section "1. Size gate (<= 3,221,225,472 bytes)"
SIZE_BYTES="$(docker image inspect -f '{{.Size}}' "$IMAGE" 2>/dev/null || echo "")"
if ! printf '%s' "$SIZE_BYTES" | grep -Eq '^[0-9]+$'; then
  printf 'image-check: FAIL: could not read image size\n' >&2
  record "size-gate" "FAIL" "docker image inspect Size unavailable"
else
  MARGIN=$((MAX_BYTES - SIZE_BYTES))
  printf 'actual: %s\nlimit:  %s\nmargin: %s\n' \
    "$(fmt_bytes "$SIZE_BYTES")" "$(fmt_bytes "$MAX_BYTES")" \
    "$(if [ "$MARGIN" -ge 0 ]; then fmt_bytes "$MARGIN"; else printf '%s OVER LIMIT' "$(fmt_bytes "$((MARGIN * -1))")"; fi)"
  if [ "$SIZE_BYTES" -le "$MAX_BYTES" ]; then
    record "size-gate" "PASS" "$(fmt_bytes "$SIZE_BYTES") <= $(fmt_bytes "$MAX_BYTES")"
  else
    record "size-gate" "FAIL" "$(fmt_bytes "$SIZE_BYTES") exceeds $(fmt_bytes "$MAX_BYTES") by $(fmt_bytes "$((SIZE_BYTES - MAX_BYTES))")"
  fi
fi

# ---------------------------------------------------------------------------
# 2. docker history --no-trunc secret scan
# ---------------------------------------------------------------------------
section "2. docker history secret scan"
HISTORY_FILE="$TMP_BASE/history.txt"
if docker history --no-trunc --format '{{.CreatedBy}}' "$IMAGE" > "$HISTORY_FILE" 2>/dev/null; then
  hist_rc=0
  bash "$SCAN_SH" --root "$REPO_ROOT" --no-tree --scan-file "$HISTORY_FILE" --label docker-history --no-allowlist "${SCAN_ARGS[@]}" > "$TMP_BASE/history-scan.out" 2>&1 || hist_rc=$?
  cat "$TMP_BASE/history-scan.out"
  if [ "$hist_rc" -eq 0 ]; then
    record "history-secret-scan" "PASS" "no secret/history patterns in docker history (lines=$(wc -l < "$HISTORY_FILE" | tr -d ' '))"
  else
    record "history-secret-scan" "FAIL" "findings in docker history --no-trunc (paths/rules printed above)"
  fi
else
  record "history-secret-scan" "FAIL" "docker history failed"
fi

# ---------------------------------------------------------------------------
# 3. Export root filesystem and scan files
# ---------------------------------------------------------------------------
EXPORT_DIR="$TMP_BASE/export"
if [ "$SKIP_EXPORT" -eq 1 ]; then
  section "3. Export filesystem scan (SKIPPED)"
  record "export-secret-scan" "SKIP" "--skip-export given"
else
  section "3. Export filesystem scan"
  mkdir -p "$EXPORT_DIR"
  CONTAINER_ID=""
  export_ok=0
  if CONTAINER_ID="$(docker create "$IMAGE" /bin/true 2>/dev/null)" && [ -n "$CONTAINER_ID" ]; then
    if docker export "$CONTAINER_ID" 2>/dev/null | tar -x -C "$EXPORT_DIR" 2>/dev/null; then
      export_ok=1
    fi
    docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
  if [ "$export_ok" -ne 1 ]; then
    printf 'image-check: FAIL: could not export filesystem\n' >&2
    record "export-secret-scan" "FAIL" "docker create/export/tar failed"
  else
    printf 'exported to: %s\n' "$EXPORT_DIR"
    exp_rc=0
    # --no-tree avoids a duplicate find() scan of the export dir; --docker-export does the scan
    # (and disables the generic personal-email rule for OS package copyright files).
    bash "$SCAN_SH" --root "$EXPORT_DIR" --no-tree --docker-export "$EXPORT_DIR" --no-allowlist "${SCAN_ARGS[@]}" > "$TMP_BASE/export-scan.out" 2>&1 || exp_rc=$?
    cat "$TMP_BASE/export-scan.out"
    if [ "$exp_rc" -eq 0 ]; then
      record "export-secret-scan" "PASS" "exported filesystem clean (env files, token shapes, forbidden paths)"
    else
      record "export-secret-scan" "FAIL" "secret/forbidden/env findings in exported filesystem (locations above)"
    fi

    # 3b. File hygiene checks over the export
    section "3b. File hygiene (export)"
    HYGIENE_FILE="$TMP_BASE/hygiene.txt"
    : > "$HYGIENE_FILE"
    # .env files (only .env.example or *.env.example allowed)
    ENV_HITS=0
    while IFS= read -r -d '' f; do
      rel="${f#"$EXPORT_DIR"/}"
      case "$(basename -- "$f")" in
        .env.example|*.env.example) ;;
        .env|.env.*)
          printf '%s: forbidden env file (.env / .env.*)\n' "$rel" >> "$HYGIENE_FILE"
          ENV_HITS=$((ENV_HITS + 1)) ;;
      esac
    done < <(find "$EXPORT_DIR" -type f \( -name '.env' -o -name '.env.*' \) -print0)
    if [ "$ENV_HITS" -eq 0 ]; then
      record "no-env-files" "PASS" "no .env files (other than .env.example) in image"
    else
      record "no-env-files" "FAIL" "$ENV_HITS .env file(s) present (see hygiene list)"
    fi

    # Source maps: flag .map files in app code and node_modules when the package ships sources.
    # Third-party packages sometimes ship .map files upstream; we report them as a hygiene finding
    # because the image contract forbids source maps in the runtime image (ARCHITECTURE §1).
    MAP_HITS=0
    while IFS= read -r -d '' f; do
      rel="${f#"$EXPORT_DIR"/}"
      printf '%s: source map shipped in image\n' "$rel" >> "$HYGIENE_FILE"
      MAP_HITS=$((MAP_HITS + 1))
    done < <(find "$EXPORT_DIR" -type f -name '*.map' -print0 2>/dev/null)
    if [ "$MAP_HITS" -eq 0 ]; then
      record "no-source-maps" "PASS" "no *.map files in image"
    else
      record "no-source-maps" "FAIL" "$MAP_HITS source map file(s) present (strip node_modules/*.map at build; see docs/RELEASE.md)"
    fi

    # node_modules build caches (e.g. .cache, .vite, .turbo)
    CACHE_HITS=0
    for cache_glob in node_modules/.cache node_modules/.vite node_modules/.turbo node_modules/.pnpm; do
      if [ -e "$EXPORT_DIR/$cache_glob" ]; then
        printf '%s: build cache present\n' "$cache_glob" >> "$HYGIENE_FILE"
        CACHE_HITS=$((CACHE_HITS + 1))
      fi
    done
    while IFS= read -r -d '' d; do
      rel="${d#"$EXPORT_DIR"/}"
      printf '%s: node_modules cache directory present\n' "$rel" >> "$HYGIENE_FILE"
      CACHE_HITS=$((CACHE_HITS + 1))
    done < <(find "$EXPORT_DIR" -type d -path '*/node_modules/.*' -maxdepth 9 -print0 2>/dev/null)
    if [ "$CACHE_HITS" -eq 0 ]; then
      record "no-nm-caches" "PASS" "no node_modules cache dirs"
    else
      record "no-nm-caches" "FAIL" "$CACHE_HITS node_modules cache dir(s) present (see hygiene list)"
    fi

    # Dev toolchain: rustc/cargo must not be in the runtime image; gcc/make/nasm ARE required P0
    # exploit-dev tools per ARCHITECTURE §9, so only Rust toolchain + dev-only package managers
    # (yarn/pnpm/corepack dev caches) and test runners are flagged.
    DEV_HITS=0
    for dev_bin in usr/bin/rustc usr/bin/cargo usr/local/bin/rustc usr/local/bin/cargo root/.cargo; do
      if [ -e "$EXPORT_DIR/$dev_bin" ]; then
        printf '%s: dev toolchain present in runtime image\n' "$dev_bin" >> "$HYGIENE_FILE"
        DEV_HITS=$((DEV_HITS + 1))
      fi
    done
    if [ "$DEV_HITS" -eq 0 ]; then
      record "no-dev-toolchain" "PASS" "no rustc/cargo in runtime image"
    else
      record "no-dev-toolchain" "FAIL" "$DEV_HITS dev toolchain path(s) present"
    fi

    if [ -s "$HYGIENE_FILE" ]; then
      printf '\nHygiene findings:\n'
      head -n 60 "$HYGIENE_FILE"
      hcount=$(wc -l < "$HYGIENE_FILE" | tr -d ' ')
      if [ "$hcount" -gt 60 ]; then printf '... (%d more lines)\n' "$((hcount - 60))"; fi
    else
      printf 'Hygiene findings: none\n'
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 4. Required runtime binaries
# ---------------------------------------------------------------------------
section "4. Required runtime binaries"
if [ "$SKIP_BINARIES" -eq 1 ]; then
  record "required-binaries" "SKIP" "--skip-binaries given"
else
  REQUIRED_BINS=(arona-exec bash curl jq nmap ffuf nuclei sqlmap file readelf objdump strings gdb python3 gcc openssl nc socat tmux ssh)
  if [ "${#EXTRA_REQUIRED[@]}" -gt 0 ]; then
    REQUIRED_BINS+=("${EXTRA_REQUIRED[@]}")
  fi
  # Deduplicate preserving order
  UNIQUE_BINS=()
  for b in "${REQUIRED_BINS[@]}"; do
    seen=0
    for u in "${UNIQUE_BINS[@]}"; do [ "$u" = "$b" ] && seen=1 && break; done
    [ "$seen" -eq 0 ] && UNIQUE_BINS+=("$b")
  done
  BIN_OK=0
  BIN_MISSING=()
  for b in "${UNIQUE_BINS[@]}"; do
    if docker run --rm --entrypoint /bin/sh "$IMAGE" -c "command -v -- \"$b\" >/dev/null 2>&1" >/dev/null 2>&1; then
      BIN_OK=$((BIN_OK + 1))
    else
      BIN_MISSING+=("$b")
    fi
  done
  printf 'checked %d required binaries: %d present, %d missing\n' "${#UNIQUE_BINS[@]}" "$BIN_OK" "${#BIN_MISSING[@]}"
  if [ "${#BIN_MISSING[@]}" -gt 0 ]; then
    printf 'missing: %s\n' "${BIN_MISSING[*]}"
    record "required-binaries" "FAIL" "missing: ${BIN_MISSING[*]}"
  else
    record "required-binaries" "PASS" "all ${#UNIQUE_BINS[@]} required binaries present"
  fi
fi

# ---------------------------------------------------------------------------
# 5. Summary
# ---------------------------------------------------------------------------
section "Summary"
printf '%-24s %-6s %s\n' "CHECK" "RESULT" "DETAIL"
printf '%-24s %-6s %s\n' "------------------------" "------" "------------------------------------------------------------"
for i in "${!CK_NAMES[@]}"; do
  printf '%-24s %-6s %s\n' "${CK_NAMES[$i]}" "${CK_STATUS[$i]}" "${CK_DETAIL[$i]}"
done
SKIPPED=""
for i in "${!CK_NAMES[@]}"; do
  if [ "${CK_STATUS[$i]}" = "SKIP" ]; then
    SKIPPED="${SKIPPED:+$SKIPPED, }${CK_NAMES[$i]}"
  fi
done
if [ "$overall" -eq 0 ]; then
  if [ -n "$SKIPPED" ]; then
    printf '\nimage-check: PASS with skips [%s] (%s) -- re-run without skip flags for a full gate\n' "$SKIPPED" "$IMAGE"
  else
    printf '\nimage-check: PASS (%s)\n' "$IMAGE"
  fi
  exit 0
else
  printf '\nimage-check: FAIL (%s) -- see failed checks above\n' "$IMAGE" >&2
  exit 1
fi
