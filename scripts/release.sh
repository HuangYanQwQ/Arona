#!/usr/bin/env bash
# Arona local release artifact preparation.
#
# Dry-run by default: prints the planned steps and exits without writing or tagging.
#
# With --prepare it creates `release/<version>/` containing:
#   - arona-exec-linux-<arch>        Rust executor binary (copied from dist/bin/arona-exec)
#   - arona-source-<version>.tar.gz  source archive (git archive HEAD when in a git repo, else
#                                    a filtered tar of tracked/whitelisted project files)
#   - SHA256SUMS                     `sha256sum -c` compatible checksums (relative file names)
#   - RELEASE_INFO.txt               version, commit, timestamp, sizes (no secrets, no env values)
#
# Optional --tag creates the annotated git tag `v<version>` (never pushes, never rewrites).
# Optional --push creates a GitHub Release (via `gh release create`) and uploads assets.
# --push NEVER runs without `GH_TOKEN` in the environment; the token is passed only through the
# process environment (never echoed, never written to argv/logs). Without GH_TOKEN the script
# prints manual instructions and exits with code 3.
#
# Usage: scripts/release.sh [OPTIONS]
#   --version <x.y.z>   Release version (default: package.json version; must be SemVer).
#   --prepare           Actually write artifacts to release/<version>/ (default is dry-run).
#   --tag               Create annotated tag v<version> pointing at HEAD (requires --prepare).
#   --push              Upload artifacts with `gh release create` (requires --prepare + GH_TOKEN).
#   --skip-build        Do not invoke scripts/build.sh before preparing.
#   --skip-tests        Do not invoke scripts/test.sh before preparing.
#   --allow-dirty       Allow preparing/pushing from a dirty git working tree.
#   --allow-mismatch    Allow --version different from package.json version.
#   --force-tag         Replace an existing local tag v<version> (never allowed with --push).
#   --notes-file <f>    Markdown release notes for --push (default: generated minimal notes).
#   --dry-run           Force dry-run even if --prepare/--push were also given.
#   -h, --help          Show this help.
#
# Environment:
#   GH_TOKEN / GITHUB_TOKEN   GitHub token for --push (presence only is reported, value never printed).
#   GH_REPO                   Optional OWNER/REPO override for gh (default: gh's git remote resolution).
#
# Exit codes: 0 = OK, 1 = artifact/build failure, 2 = usage error, 3 = push prerequisites missing.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
RELEASE_ROOT="$ROOT/release"

VERSION=""
MODE_DRY_RUN=1
PREPARE=0
TAG=0
PUSH=0
SKIP_BUILD=0
SKIP_TESTS=0
ALLOW_DIRTY=0
ALLOW_MISMATCH=0
FORCE_TAG=0
NOTES_FILE=""

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() { printf 'release: ERROR: %s\n' "$*" >&2; exit 2; }
fail() { printf 'release: FAIL: %s\n' "$*" >&2; exit 1; }
log() { printf 'release: %s\n' "$*"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || die "--version requires a value"
      VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#--version=}"; shift ;;
    --prepare) PREPARE=1; MODE_DRY_RUN=0; shift ;;
    --tag) TAG=1; shift ;;
    --push) PUSH=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --allow-mismatch) ALLOW_MISMATCH=1; shift ;;
    --force-tag) FORCE_TAG=1; shift ;;
    --notes-file)
      [ "$#" -ge 2 ] || die "--notes-file requires a file"
      NOTES_FILE="$2"; shift 2 ;;
    --notes-file=*) NOTES_FILE="${1#--notes-file=}"; shift ;;
    --dry-run) MODE_DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

cd "$ROOT"

# --- Resolve & validate version ---
PKG_VERSION="$(node -e 'const fs=require("node:fs");console.log(JSON.parse(fs.readFileSync("package.json","utf8")).version)' 2>/dev/null || true)"
[ -n "$PKG_VERSION" ] || fail "cannot read package.json version"
if [ -z "$VERSION" ]; then VERSION="$PKG_VERSION"; fi
if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  die "version '$VERSION' is not SemVer (expected MAJOR.MINOR.PATCH[-prerelease])"
fi
if [ "$VERSION" != "$PKG_VERSION" ] && [ "$ALLOW_MISMATCH" -ne 1 ]; then
  die "version $VERSION != package.json version $PKG_VERSION (pass --allow-mismatch to override)"
fi

TAG_NAME="v$VERSION"
OUT_DIR="$RELEASE_ROOT/$VERSION"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) PLATFORM_ARCH="amd64" ;;
  aarch64|arm64) PLATFORM_ARCH="arm64" ;;
  *) PLATFORM_ARCH="$ARCH" ;;
esac
EXEC_BIN_NAME="arona-exec-linux-$PLATFORM_ARCH"
SOURCE_NAME="arona-source-$VERSION.tar.gz"
INFO_NAME="RELEASE_INFO.txt"
SUMS_NAME="SHA256SUMS"

IS_GIT=0
GIT_COMMIT="unknown"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  IS_GIT=1
  GIT_COMMIT="$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
fi

log "root=$ROOT version=$VERSION tag=$TAG_NAME arch=$PLATFORM_ARCH mode=$([ "$MODE_DRY_RUN" -eq 1 ] && echo dry-run || echo prepare)"

# --- Preflight checks ---
if [ "$IS_GIT" -eq 1 ] && [ "$ALLOW_DIRTY" -ne 1 ]; then
  if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null || true)" ]; then
    fail "git working tree has uncommitted changes (commit first, or pass --allow-dirty for local scratch builds)"
  fi
fi

if [ "$MODE_DRY_RUN" -eq 1 ]; then
  log "DRY-RUN plan (no files written, no tag created, no network calls):"
  log "  1. run scripts/build.sh (unless --skip-build) -> dist/index.js + dist/bin/arona-exec"
  log "  2. run scripts/test.sh (unless --skip-tests)"
  log "  3. mkdir -p release/$VERSION"
  log "  4. copy dist/bin/arona-exec -> release/$VERSION/$EXEC_BIN_NAME (chmod 0755)"
  log "  5. create source archive -> release/$VERSION/$SOURCE_NAME $( [ "$IS_GIT" -eq 1 ] && echo '(git archive HEAD)' || echo '(filtered tar)' )"
  log "  6. write release/$VERSION/$INFO_NAME and release/$VERSION/$SUMS_NAME"
  [ "$TAG" -eq 1 ] && log "  7. git tag -a $TAG_NAME -m \"Arona $TAG_NAME\" (only if --prepare)"
  if [ "$PUSH" -eq 1 ]; then
    if [ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]; then
      log "  8. push: gh release create $TAG_NAME (GH_TOKEN present; value never printed) -- files from release/$VERSION/"
    else
      log "  8. push: BLOCKED -- GH_TOKEN (or GITHUB_TOKEN) is not set; manual instructions will be printed"
    fi
  fi
  log "re-run with --prepare to create artifacts; add --tag and --push when ready."
  exit 0
fi

# --- Prepare artifacts ---
if [ "$PUSH" -eq 1 ]; then
  if [ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]; then
    log "push prerequisites: GH_TOKEN (or GITHUB_TOKEN) is MISSING"
    log "manual commands (run yourself after exporting GH_TOKEN; never pass tokens on the command line):"
    log "  git tag -a $TAG_NAME -m \"Arona $TAG_NAME\" && git push origin $TAG_NAME"
    log "  gh release create $TAG_NAME --title \"Arona $TAG_NAME\" --notes-file <notes.md> \\"
    log "    $OUT_DIR/$EXEC_BIN_NAME $OUT_DIR/$SOURCE_NAME $OUT_DIR/$SUMS_NAME"
    exit 3
  fi
  if [ "$FORCE_TAG" -eq 1 ]; then
    fail "--force-tag cannot be combined with --push"
  fi
  command -v gh >/dev/null 2>&1 || { log "push prerequisites: gh CLI is MISSING"; exit 3; }
fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  log "building via scripts/build.sh"
  bash "$SCRIPT_DIR/build.sh"
else
  log "build skipped (--skip-build)"
fi

if [ "$SKIP_TESTS" -eq 0 ]; then
  log "testing via scripts/test.sh"
  bash "$SCRIPT_DIR/test.sh"
else
  log "tests skipped (--skip-tests)"
fi

[ -f dist/index.js ] || fail "dist/index.js missing; run scripts/build.sh first"
[ -f dist/bin/arona-exec ] || fail "dist/bin/arona-exec missing (Rust crate not built or --skip-rust used); cannot assemble release"
[ -x dist/bin/arona-exec ] || fail "dist/bin/arona-exec is not executable"

if [ "$TAG" -eq 1 ] && [ "$IS_GIT" -ne 1 ]; then
  fail "--tag requires a git repository"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

log "copying binary -> release/$VERSION/$EXEC_BIN_NAME"
cp -f dist/bin/arona-exec "$OUT_DIR/$EXEC_BIN_NAME"
chmod 0755 "$OUT_DIR/$EXEC_BIN_NAME"

log "creating source archive -> release/$VERSION/$SOURCE_NAME"
if [ "$IS_GIT" -eq 1 ]; then
  git archive --format=tar.gz --prefix="arona-$VERSION/" -o "$OUT_DIR/$SOURCE_NAME" HEAD
else
  tar --exclude='./node_modules' --exclude='./dist' --exclude='./release' --exclude='./.git' \
      --exclude='./.workpile' --exclude='./.tmp' --exclude='./.scratch' --exclude='./coverage' \
      --exclude='./target' --exclude='./crates/*/target' --exclude='./.env' --exclude='./.env.*' \
      --exclude='./*.key' --exclude='./*.pem' --exclude='./*.sqlite*' --exclude='./*.log' \
      -czf "$OUT_DIR/$SOURCE_NAME" .
fi

{
  printf 'name: arona\n'
  printf 'version: %s\n' "$VERSION"
  printf 'tag: %s\n' "$TAG_NAME"
  printf 'commit: %s\n' "$GIT_COMMIT"
  printf 'arch: %s (%s)\n' "$PLATFORM_ARCH" "$(uname -s)"
  printf 'node: %s\n' "$(node --version 2>/dev/null || echo unknown)"
  printf 'built_at_utc: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'binary: %s (%s bytes)\n' "$EXEC_BIN_NAME" "$(stat -c '%s' "$OUT_DIR/$EXEC_BIN_NAME" 2>/dev/null || stat -f '%z' "$OUT_DIR/$EXEC_BIN_NAME")"
  printf 'source_archive: %s (%s bytes)\n' "$SOURCE_NAME" "$(stat -c '%s' "$OUT_DIR/$SOURCE_NAME" 2>/dev/null || stat -f '%z' "$OUT_DIR/$SOURCE_NAME")"
  printf 'notes: local build; see docs/RELEASE.md and docs/IMPLEMENTATION_STATUS.md for evidence levels\n'
} > "$OUT_DIR/$INFO_NAME"

(
  cd "$OUT_DIR"
  : > "$SUMS_NAME.tmp"
  for f in "$EXEC_BIN_NAME" "$SOURCE_NAME" "$INFO_NAME"; do
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$f" >> "$SUMS_NAME.tmp"
    else
      shasum -a 256 "$f" >> "$SUMS_NAME.tmp"
    fi
  done
  mv "$SUMS_NAME.tmp" "$SUMS_NAME"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$SUMS_NAME" >/dev/null
  fi
)
log "checksums written -> release/$VERSION/$SUMS_NAME"
cat "$OUT_DIR/$SUMS_NAME" | sed 's/^/  /'

if [ "$TAG" -eq 1 ]; then
  if git rev-parse -q --verify "refs/tags/$TAG_NAME" >/dev/null 2>&1; then
    if [ "$FORCE_TAG" -eq 1 ]; then
      log "replacing existing local tag $TAG_NAME (--force-tag; local only, not pushed)"
      git tag -f -a "$TAG_NAME" -m "Arona $TAG_NAME"
    else
      fail "local tag $TAG_NAME already exists (use --force-tag to replace locally, or bump version)"
    fi
  else
    git tag -a "$TAG_NAME" -m "Arona $TAG_NAME"
    log "created annotated local tag $TAG_NAME at $(git rev-parse --short HEAD)"
  fi
  log "tag NOT pushed (run: git push origin $TAG_NAME only when ready)"
fi

if [ "$PUSH" -eq 1 ]; then
  command -v gh >/dev/null 2>&1 || { log "push prerequisites: gh CLI is MISSING"; exit 3; }
  # Ensure the tag exists locally; create it if --tag was not given explicitly.
  if ! git rev-parse -q --verify "refs/tags/$TAG_NAME" >/dev/null 2>&1; then
    git tag -a "$TAG_NAME" -m "Arona $TAG_NAME"
    log "created annotated local tag $TAG_NAME"
  fi
  PUSH_NOTES="$OUT_DIR/RELEASE_NOTES.generated.md"
  if [ -n "$NOTES_FILE" ]; then
    [ -f "$NOTES_FILE" ] || die "--notes-file not found: $NOTES_FILE"
    PUSH_NOTES="$NOTES_FILE"
  else
    {
      printf '## Arona %s\n\n' "$VERSION"
      printf 'Local release artifacts built from commit `%s`.\n\n' "$GIT_COMMIT"
      printf 'Assets: `%s`, `%s`, `%s`. Verify with `sha256sum -c %s`.\n\n' "$EXEC_BIN_NAME" "$SOURCE_NAME" "$SUMS_NAME" "$SUMS_NAME"
      printf 'See docs/IMPLEMENTATION_STATUS.md for current evidence levels; this release does not claim a live Tsecbench v2 benchmark pass unless recorded there.\n'
    } > "$PUSH_NOTES"
  fi
  log "creating GitHub Release $TAG_NAME via gh (GH_TOKEN supplied through environment; never printed)"
  gh release create "$TAG_NAME" \
    --title "Arona $TAG_NAME" \
    --notes-file "$PUSH_NOTES" \
    "$OUT_DIR/$EXEC_BIN_NAME" "$OUT_DIR/$SOURCE_NAME" "$OUT_DIR/$SUMS_NAME" "$OUT_DIR/$INFO_NAME"
  log "pushed release $TAG_NAME"
fi

log "DONE: artifacts in release/$VERSION"
