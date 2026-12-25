#!/usr/bin/env bash
# Dependency checklist for the Arona build — names only, never values.
set -u
echo "== versions =="
node --version 2>&1 || true
npm --version 2>&1 || true
cargo --version 2>&1 || true
rustc --version 2>&1 || true
git --version 2>&1 || true
docker --version 2>&1 || true
pi --version 2>&1 || true

echo "== env presence (SET/MISSING only) =="
for v in BENCHMARK_BASE_URL BENCHMARK_TOKEN LLM_API_BASE LLM_API_KEY LLM_MODEL LLM_REASONING_EFFORT LLM_CONTEXT_WINDOW LLM_MAX_OUTPUT_TOKENS ARONA_STATE_DIR ARONA_WORKSPACE_DIR; do
  if [ -n "${!v:-}" ]; then echo "$v=SET"; else echo "$v=MISSING"; fi
done
