#!/usr/bin/env bash
# Build the Arona runtime image and print exact size metadata.
#
# Usage: scripts/docker-build.sh [image-tag] [--no-cache] [--check]
#   image-tag   defaults to arona:local
#   --no-cache  pass --no-cache to docker build
#   --check     run scripts/image-check.sh against the built image afterwards (slow: export scan)
#
# Build context is the repo root; the Dockerfile copies only an explicit allowlist
# (package*.json, tsconfig.json, src/, skills/, crates/arona-exec/, deploy/docker-entrypoint.sh).
# No secrets are ever passed to the build.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="arona:local"
NO_CACHE=0
RUN_CHECK=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-cache) NO_CACHE=1; shift ;;
    --check) RUN_CHECK=1; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) echo "docker-build: unknown option: $1" >&2; exit 2 ;;
    *) IMAGE="$1"; shift ;;
  esac
done

DOCKERFILE="$REPO_ROOT/deploy/Dockerfile"
[ -f "$DOCKERFILE" ] || { echo "docker-build: missing $DOCKERFILE" >&2; exit 2; }
command -v docker >/dev/null 2>&1 || { echo "docker-build: docker CLI not found" >&2; exit 2; }

cd "$REPO_ROOT"
BUILD_ARGS=(build --progress=plain -t "$IMAGE" -f "$DOCKERFILE")
if [ "$NO_CACHE" -eq 1 ]; then BUILD_ARGS+=(--no-cache); fi
docker "${BUILD_ARGS[@]}" .

SIZE="$(docker image inspect -f '{{.Size}}' "$IMAGE")"
ID="$(docker image inspect -f '{{.Id}}' "$IMAGE")"
MAX=3221225472
printf 'image: %s\nid:    %s\nsize:  %s bytes (%.1f MiB)\nlimit: %s bytes (3072.0 MiB)\nmargin: %s bytes\n' \
  "$IMAGE" "$ID" "$SIZE" "$(awk -v b="$SIZE" 'BEGIN{print b/1048576}')" "$MAX" "$((MAX - SIZE))"
if [ "$SIZE" -gt "$MAX" ]; then
  echo "docker-build: size gate FAILED" >&2
  exit 1
fi
echo "docker-build: size gate PASS"

if [ "$RUN_CHECK" -eq 1 ]; then
  exec bash "$REPO_ROOT/scripts/image-check.sh" "$IMAGE"
fi
