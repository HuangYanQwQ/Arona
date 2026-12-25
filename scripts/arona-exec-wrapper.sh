#!/usr/bin/env bash
# Wrapper used only for local evaluation: runs ./dist/index.js with node when invoked as `arona`.
exec node "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/dist/index.js" "$@"
