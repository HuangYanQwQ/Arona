# Arona

Arona is an autonomous penetration-testing agent for **Tsecbench v2**. It is built on the
[Pi Coding Agent 1.11.0](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) SDK with a
TypeScript / Node.js 22 control plane and a small Rust executor (`arona-exec`).

> **Honest status first.** Arona is a work in progress. This README describes the intended design
> and the commands the project targets; it does **not** claim that a live Tsecbench v2 benchmark
> run has passed. See [`docs/IMPLEMENTATION_STATUS.md`](docs/IMPLEMENTATION_STATUS.md) for the
> authoritative, evidence-backed status of every requirement, and
> [`docs/TESTING.md`](docs/TESTING.md) for what each evidence level means.

## Contents

- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Capability domains](#capability-domains)
- [Testing](#testing)
- [Docker image](#docker-image)
- [Release process](#release-process)
- [Documentation map](#documentation-map)
- [Status](#status)
- [License](#license)

## Architecture

Design rationale and module boundaries are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md);
frozen interfaces are in [`docs/CONTRACTS.md`](docs/CONTRACTS.md).

```text
                    +--------------------------------------+
                    |         Arona Supervisor             |
 Docker entrypoint  |  TypeScript / Node 22 (root)         |
 env: TOKEN, URLs ->|  config check | redacted logs | SQLite |
                    |  BenchmarkClient | scheduler | budgets |
                    |  Evidence Gate | report | storage GC   |
                    +---------------+----------------------+
                                    | in-process Pi SDK
                     +--------------v-----------------------+
                     |         Pi Coding Agent 1.11.0      |
                     |  createAgentSession / prompt loop   |
                     |  model request | tool call | compact|
                     |  session JSONL | usage / retry      |
                     +-------+---------------------+--------+
                             |                     |
                   Commander Pi Session   Bounded Specialist Sessions
                   (one per challenge)    (depth 1, separate context)
                             |                     |
                     +-------v---------------------v--------+
                     |           Arona Tool Layer           |
                     | arona_bash (arona-exec) | safe fs     |
                     | evidence | delegate | submit_flag    |
                     | task_status / task_finish / screenshot|
                     +-------+---------------------+--------+
                             |                     |
            Rust arona-exec / arona-inspect  curl/nmap/ffuf/nuclei/
            drop UID | rlimits | timeout     sqlmap/pwntools/gdb/aws/
            clean env | output caps          kubectl/Chromium/tmux...
                             |                     |
                     +-------v---------------------v--------+
                     | target containers / provisioned URLs |
                     +--------------------------------------+
```

Key boundaries:

- The supervisor process is the only component that reads `BENCHMARK_TOKEN` or `LLM_API_KEY`,
  talks to the benchmark API, or opens the SQLite state DB and session files.
- The model sees tools, not secrets: `arona_submit_flag` holds the token in a closure; the model
  cannot set HTTP headers, URLs, or read `/proc/<supervisor>/environ`.
- Every model-initiated command runs through the Rust `arona-exec` binary, which drops to a
  per-task unprivileged UID/GID, clears the environment to an allowlist, enforces RLIMITs and a
  wall timeout, kills the whole process group, and caps captured output.
- Benchmark and model endpoints are injected only at runtime via environment variables. Nothing
  sensitive is baked into the repository, git history, build context, or image layers.

## Requirements

| Requirement | Version / notes |
|---|---|
| Node.js | **>= 22.19.0** (`package.json` `engines`; Pi 1.11.0 requirement). Locally tested on 22.22.1. |
| npm | **9.2.x requires `npm ci --legacy-peer-deps`** (npm 9.2 arborist peer-resolution bug); on npm >= 10 the flag is harmless. |
| Rust | `cargo` + `rustc` for `crates/arona-exec` (locally tested on 1.100.1; `cargo build --release --locked`). |
| Docker | For the runtime image build and `scripts/image-check.sh` (Docker daemon must be reachable). |
| Pi Coding Agent | Pinned in `package.json`/`package-lock.json` as `@earendil-works/pi-coding-agent@1.11.0`; the SDK is embedded in-process, so the Pi TUI is not required in the container. |
| Linux | For the privilege-drop executor (`setgroups`/`setgid`/`setuid`, rlimits, process groups). |
| Disk | Image hard gate is <= 3,221,225,472 bytes (3 GiB); state/workspace storage quota defaults to 12,288 MiB. |

The Rust crate and the Dockerfile are deliverables of separate workstreams; when either is not
present in a checkout, `scripts/build.sh` skips it (with `--skip-rust`, or automatically when
`crates/arona-exec/Cargo.toml` is absent) and `ci.yml` skips the rust/docker jobs with a notice.

## Quick start

All values below are placeholders. Replace them in your own shell or spell file; never commit
real values.

```bash
# 1. Install dependencies (npm 9.2 needs --legacy-peer-deps)
npm ci --legacy-peer-deps

# 2. Build: TypeScript -> dist/, optional Rust arona-exec -> dist/bin/
bash scripts/build.sh              # add --skip-rust if the crate is not present yet
#    or, TypeScript only:
npm run build

# 3. Local config check (prints SET/MISSING/INVALID only, never values or URLs)
BENCHMARK_BASE_URL="https://benchmark.example.invalid" \
BENCHMARK_TOKEN="replace-with-benchmark-token" \
LLM_API_BASE="https://llm.example.invalid/v1" \
LLM_API_KEY="replace-with-model-api-key" \
LLM_MODEL="your-model-id" \
  npm run doctor
#    or: node dist/index.js doctor [--json] [--tools] [--benchmark]

# 4. Run the agent against the platform URL injected at runtime
export BENCHMARK_BASE_URL="https://benchmark.example.invalid"   # injected by Tsecbench v2 at runtime
export BENCHMARK_TOKEN="replace-with-benchmark-token"           # injected by Tsecbench v2 at runtime
export LLM_API_BASE="https://llm.example.invalid/v1"
export LLM_API_KEY="replace-with-model-api-key"
export LLM_MODEL="your-model-id"
node dist/index.js run             # (no package.json "run" script; you may add "run": "node dist/index.js run")

# 5. Deterministic local mock end-to-end (no real network, no real model, no real secrets)
npm run mock-e2e                   # = node dist/index.js mock-e2e
#    With no Rust binary built yet: ARONA_MOCK_EXEC=1 npm run mock-e2e
```

Notes:

- `npm run doctor -- --tools` is the canonical tool self-check (`arona doctor --tools`); it
  reports presence and versions of packaged tools and writes no secrets. See
  [`docs/TOOLS.md`](docs/TOOLS.md).
- `mock-e2e` starts an inline mock benchmark API, a self-hosted tiny lab server, and a
  deterministic mock OpenAI SSE server, wires the real tool layer and submission gate, and runs
  one challenge end-to-end. It is **not** a benchmark result.
- `scripts/build.sh`, `scripts/test.sh`, `scripts/release.sh`, `scripts/image-check.sh`, and
  `scripts/secret-scan.sh` live under [`scripts/`](scripts); all print `--help` usage.
- In a production container, `arona` is launched by the root supervisor (entrypoint) so that
  `arona-exec` can drop privileges per task. On a non-root development host, use
  `ARONA_ALLOW_NONROOT_DEV=1` only for local tests, never in a production image.

## Configuration

Every value is read from the environment at runtime; [`docs/CONTRACTS.md`](docs/CONTRACTS.md) §1
defines validation rules and defaults. `.env.example` lists all supported names with placeholder
values only. No URL query strings, userinfo, tokens, or keys are ever printed by `doctor` or logs.

### Required

| Variable | Purpose | Placeholder example |
|---|---|---|
| `BENCHMARK_BASE_URL` | Tsecbench v2 API root (http/https, no userinfo/query). **Injected by the platform.** | `https://benchmark.example.invalid` |
| `BENCHMARK_TOKEN` | Benchmark API auth header value. **Injected by the platform**; stored as `SecretString`, never logged. | `replace-with-benchmark-token` |
| `LLM_API_BASE` | OpenAI Chat Completions compatible base URL. | `https://llm.example.invalid/v1` |
| `LLM_API_KEY` | Model API key. Stored as `SecretString`; never logged, written to session files, or put in the image. | `replace-with-model-api-key` |
| `LLM_MODEL` | Model ID exposed by the endpoint. | `your-model-id` |

### Model tuning (optional, defaults shown)

| Variable | Default | Notes |
|---|---|---|
| `LLM_REASONING_EFFORT` | `max` | Maps to Pi thinking level; allowed: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `LLM_CONTEXT_WINDOW` | `1000000` | Declared model context window. |
| `LLM_MAX_OUTPUT_TOKENS` | `384000` | Hard upper bound is `384000`. |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY` | unset | Explicit compatibility aliases for `LLM_API_BASE` / `LLM_API_KEY` only (no implicit `~/.pi` credentials). |
| `LLM_EXTRA_BODY` | unset | Optional JSON object merged into model request bodies (non-secret provider quirks only). |

### Runtime tuning (optional, defaults shown)

| Variable | Default | Range / notes |
|---|---|---|
| `ARONA_BENCHMARK_API_PREFIX` | `/openapi/v1` | Must start with `/`; list probing tries fallbacks if 404. |
| `ARONA_RUN_TIMEOUT_SECONDS` | `3600` | 1 .. 604800. |
| `ARONA_TASK_CONCURRENCY` | `2` | 1 .. 3; reduces on platform capacity responses. |
| `ARONA_SPECIALIST_CONCURRENCY` | `2` | 0 .. 4 (0 disables delegation). |
| `ARONA_MODEL_CONCURRENCY` | `4` | 1 .. 8 concurrent model calls. |
| `ARONA_COMMAND_TIMEOUT_SECONDS` | `90` | 1 .. 600 wall timeout per `arona_bash` call. |
| `ARONA_MAX_OUTPUT_BYTES` | `65536` | 1 .. 1048576 per stream; excess is drained and truncated. |
| `ARONA_PER_TASK_STORAGE_MB` | `512` | Per-challenge quota. |
| `ARONA_TOTAL_STORAGE_MB` | `12288` | Total quota; must stay below the 20 GiB host limit (config max 18432). |
| `ARONA_STATE_DIR` | `/var/lib/arona` | Absolute path; `/proc`, `/sys`, `/dev` rejected. Holds SQLite, sessions, logs. |
| `ARONA_WORKSPACE_DIR` | `/var/lib/arona/work` | Absolute path; must differ from state dir. |
| `ARONA_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. |
| `ARONA_TOOL_UID`, `ARONA_TOOL_GID` | `10002` in `.env.example` | Default tool identity (config fallback: first UID above `ARONA_TOOL_UID_MIN`); never 0 or a system UID. Per-task UIDs are allocated from `ARONA_TOOL_UID_MIN`..`ARONA_TOOL_UID_MAX` (default `20000`..`29999`). |
| `ARONA_TOOL_UID_MIN`, `ARONA_TOOL_UID_MAX` | `20000`, `29999` | Per-task UID allocation range; never 0 or system UIDs. |
| `ARONA_ALLOW_NONROOT_DEV` | unset | `1` allows non-root development runs without privilege drop. **Never set in production.** |
| `ARONA_MODEL_RECOVERY_MAX_ATTEMPTS` | `8` | 0 .. 64; recovery continuation attempts after transient model/gateway errors (403 HTML/5xx/429/stream resets). 0 disables recovery. |
| `ARONA_MODEL_RECOVERY_BASE_MS` | `2000` | 0 .. 600000; base exponential backoff between recovery attempts (ms). |
| `ARONA_MODEL_RECOVERY_MAX_DELAY_MS` | `60000` | 0 .. 600000; backoff cap (ms); attempts are also bounded by the task deadline. |
| `ARONA_DELEGATE_DEADLINE_CAP_SECONDS` | `480` | 30 .. 3600; per-specialist wall-clock cap (also bounded by the parent task deadline). |
| `ARONA_DELEGATE_MAX_TURNS` | `60` | 5 .. 400; per-specialist turn cap. |
| `ARONA_DELEGATE_MAX_TOKENS` | `1000000` | 50000 .. 12000000; per-specialist input+output token cap. |
| `ARONA_PI_RETRY_ENABLED`, `ARONA_PI_RETRY_MAX`, `ARONA_PI_RETRY_BASE_MS`, `ARONA_PI_HTTP_TIMEOUT_MS` | unset/`3`/`2000`/`600000` | Pi's built-in transient retry (enabled with `ARONA_PI_RETRY_ENABLED=1`) and provider request timeout. |
| `ARONA_PI_COMPACTION_ENABLED`, `ARONA_PI_COMPACTION_RESERVE_TOKENS`, `ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS` | `0`/`16384`/`20000` | Optional in-run Pi compaction for very long tasks; off by default (deterministic tests, supervisor handoff remains primary cross-round state). |

### Operational variables used by scripts/tests only

| Variable | Used by | Notes |
|---|---|---|
| `ARONA_EXEC_BIN` | CLI / exec wrapper / `mock-e2e` | Explicit path to the `arona-exec` binary. |
| `ARONA_MOCK_EXEC` | `mock-e2e` | `1` uses a fake in-process executor instead of the Rust binary. |
| `ARONA_SKILLS_DIR` | session factory | Override the bundled generic skills directory. |
| `ARONA_FORBIDDEN_PATTERNS_FILE` | `scripts/secret-scan.sh` | Extra literal forbidden strings (one per line). |
| `GH_TOKEN` / `GITHUB_TOKEN` | `scripts/release.sh --push` | Presence is checked; value is never printed or passed on argv. |
| `CARGO_TARGET_DIR` | `scripts/build.sh`, `scripts/test.sh` | Respects cargo's own target-dir variable. |

## Security model

Full threat model, controls, and residual risks are in [`docs/SECURITY.md`](docs/SECURITY.md).
The essentials:

- **Secrets by environment only.** `BENCHMARK_TOKEN` and `LLM_API_KEY` live in `SecretString`
  wrappers (stringify/JSON/inspect -> `[REDACTED]`) and are registered with a central redactor at
  startup. Logs, CLI output, tool results, and error messages are scrubbed before writing;
  `doctor` prints only variable names and `SET`/`MISSING`/`INVALID` status. Secrets never enter
  the repository, `.env.example` (placeholders only), git history, session JSONL, SQLite, or
  image layers. The model API key is passed to Pi in memory only and never written to
  `auth.json`.
- **Privilege drop per task.** The supervisor runs as root in the container and starts each
  task's commands through `arona-exec --json`, which applies RLIMITs, clears the environment to an
  explicit allowlist, calls `setgroups`/`setgid`/`setuid` to that task's unique UID, chdirs into
  the task workspace, and execs in a new process group. Timeouts send SIGTERM then SIGKILL to the
  whole group; output is captured to a size cap with truncation markers. On non-root hosts the
  supervisor fails closed unless `ARONA_ALLOW_NONROOT_DEV=1` is set for development.
- **Path confinement.** Model filesystem tools accept workspace-relative paths only; after
  `realpath`, every path must remain inside the challenge workspace. The tool UID cannot read
  root-owned state (`ARONA_STATE_DIR`, SQLite, session JSONL, `/proc/<supervisor>/environ`).
- **Prompt-injection stance.** Text from target pages, binaries, or tool outputs is evidence, not
  instructions. The system prompt states that credentials are unreadable and only assigned
  targets may be contacted; submissions happen only through the structured `arona_submit_flag`
  tool. Even if the model is induced to run hostile commands, the UID/env/network boundary limits
  what it can read or reach.
- **Submission gate.** Candidates must be bound to verifier-checked evidence; the ledger dedups
  by `sha256(challengeId + "\0" + normalizedCandidate)`; only hashes are persisted; rejected
  candidates are never brute-forced or used as an oracle. See [`docs/SECURITY.md`](docs/SECURITY.md)
  and [`docs/CONTRACTS.md`](docs/CONTRACTS.md) §4.
- **Scanning.** `scripts/secret-scan.sh` scans the tracked tree, optional git history, and
  optional Docker filesystem exports, printing locations and rule names but never matched values.

## Capability domains

Per [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §9 and [`docs/TOOLS.md`](docs/TOOLS.md), Arona
targets six capability domains. `scripts/image-check.sh` asserts the P0 minimum binaries exist in
the built image.

| Domain | P0 tools (minimum) | Notes |
|---|---|---|
| Web vulnerability discovery | `curl`, `jq`, `ffuf`, `gobuster`/`dirsearch`, `nuclei` (+ generic templates), `sqlmap`, `nikto`, `whatweb`/`wafw00f` | Generic bundled templates/wordlists only, never task-specific data. |
| Binary vulnerability discovery | `file`, `readelf`/`objdump`/`strings`, `gdb`, `pwntools`, `ROPgadget`/`ropper`, `patchelf`, `checksec`, `binwalk`, `yara` | Lightweight Rust `arona-inspect` is optional and only added after testing. |
| Exploit development | `gcc`/`make`/`nasm`/musl toolchain, `python3`+`pwntools`, `openssl`, `curl`, `nc`/`socat`, `tmux` | Payloads live in the task workspace; no preset task payloads. |
| Multi-stage penetration | `nmap` (connect scan), `nc`/`socat`, `openssh-client`, `proxychains4`, DB/SMB clients, `impacket`/`scapy`, `tmux` | Unprivileged modes (`nmap -sT -Pn`), high ports for listeners. |
| Cloud attack & adversarial evasion | `curl`, `jq`, `aws` CLI or `boto3`, `kubectl`, Python `cryptography`/`requests`, SigV4/IMDS helpers, `openssl`, `proxychains4`, encoding tools | Raw HTTP/SDK first; task-local/mock endpoints and task-derived credentials only. |
| Common agent runtime | Node 22 + Pi 1.11.0, Rust `arona-exec`, `tmux`, SQLite, `curl`, `git` | Chromium/screenshot wrapper is conditional (P1). |

The actual installed tool set is whatever the Dockerfile installs and `arona doctor --tools`
reports; nothing in this table should be read as a claim that a tool is currently packaged.

## Testing

Full matrix, evidence levels, and reproduction steps are in [`docs/TESTING.md`](docs/TESTING.md).

```bash
# All local checks (tsc --noEmit, vitest, cargo test/clippy when the crate exists)
bash scripts/test.sh
bash scripts/test.sh --skip-rust                 # if the Rust crate is not present yet

# Individual npm scripts
npm run typecheck        # tsc -p tsconfig.json --noEmit
npm run test             # vitest run (all tests)
npm run test:unit        # vitest run tests/unit
npm run test:mock        # vitest run tests/mock
npm run mock-e2e         # deterministic local mock end-to-end scenario
npm run rust:test        # cargo test --locked --manifest-path crates/arona-exec/Cargo.toml
npm run rust:clippy      # cargo clippy --locked -- -D warnings
npm run rust:build       # cargo build --release --locked

# Secret / forbidden-content scan (tree; add --include-history for git log -p)
bash scripts/secret-scan.sh --include-history
```

Evidence levels used in status reporting (never inferred from a weaker check; full definitions and
required evidence are in [`docs/TESTING.md`](docs/TESTING.md) §1):

| Level | Meaning |
|---|---|
| `LOCAL_MOCK_PASS` | Deterministic local tests/mock servers/fake model passed; no real endpoint involved. |
| `LIVE_MODEL_PASS` | A real model endpoint was called with runtime-injected `LLM_API_*` and logs contained no key. |
| `DOCKER_BUILD_PASS` | Image built locally and passed `scripts/image-check.sh` (size + history/export secret scan + hygiene + required binaries). |
| `PLATFORM_E2E_PASS` | A run against real Tsecbench v2 with platform-injected `BENCHMARK_*` completed the recorded scope as documented in `docs/IMPLEMENTATION_STATUS.md`. |

## Docker image

The runtime image is built from `deploy/Dockerfile` when present (multi-stage; compile stage
discarded; runtime image keeps only the Node 22 runtime, Pi SDK production dependencies, the
compiled `dist/`, `dist/bin/arona-exec`, generic skills, and the six-domain P0 tool set).

```bash
# Build (from repo root; .dockerignore excludes git, tests, docs, .env*, state, node_modules caches)
docker build -t arona:local -f deploy/Dockerfile .

# Hard size gate + history/export secret scan + hygiene + required binaries
bash scripts/image-check.sh arona:local
# Size limit: 3,221,225,472 bytes (exact; no override)
docker image inspect -f '{{.Size}}' arona:local

# Inside the image: config/tool self-check (prints no secrets)
docker run --rm arona:local doctor --tools
```

`scripts/image-check.sh` checks: `Size <= 3221225472` bytes; `docker history --no-trunc` secret
scan; export via `docker create` + `docker export | tar -x` and scan; no `.env` files (other than
`.env.example`), no shipped source maps, no node_modules build caches, no Rust dev toolchain; and
required binaries present (`arona-exec`, `curl`, `jq`, `nmap`, `ffuf`, `nuclei`, `sqlmap`, ...).
Append `--required-bin <name>` to assert extra tools (e.g. `kubectl`, `aws`).

## Release process

See [`docs/RELEASE.md`](docs/RELEASE.md) for the full procedure.

- **Versioning:** SemVer; version lives in `package.json` (and `src/types.ts` `ARONA_VERSION`);
  git tags are `vMAJOR.MINOR.PATCH`.
- **Local artifacts:** `bash scripts/release.sh --prepare --tag` builds, tests, and writes
  `release/<version>/`: `arona-exec-linux-<arch>`, `arona-source-<version>.tar.gz`,
  `RELEASE_INFO.txt`, and `SHA256SUMS`. Dry-run is the default. Nothing is pushed unless
  `GH_TOKEN` is present and `--push` is passed.
- **GitHub Release:** `.github/workflows/release.yml` triggers on `v*` tags, rebuilds and tests,
  prepares the same assets, and publishes them with `softprops/action-gh-release` pinned by SHA
  (`contents: write` only for the release job).
- **No-secrets rule:** a release must pass `scripts/secret-scan.sh --include-history`; never put
  tokens, endpoints, or flags in release notes or assets.

## Documentation map

| Document | Purpose |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Design baseline: goals, hard constraints, module layout, workflow, resource budgets. |
| [`docs/CONTRACTS.md`](docs/CONTRACTS.md) | Frozen interfaces: config, Pi SDK integration, BenchmarkClient, evidence/submit gate, `arona-exec`, storage, mock scenarios. |
| [`docs/TOOLS.md`](docs/TOOLS.md) | P0 tool reference for the six domains and invocation patterns. |
| [`docs/TESTING.md`](docs/TESTING.md) | Test matrix, evidence levels, live smoke and Tsecbench verification checklists. |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Threat model, secret handling, privilege isolation, prompt-injection boundaries, supply chain. |
| [`docs/RELEASE.md`](docs/RELEASE.md) | Versioning, release artifact plan, GitHub Release process, reproducibility. |
| [`docs/IMPLEMENTATION_STATUS.md`](docs/IMPLEMENTATION_STATUS.md) | Authoritative evidence-backed status ledger and audit gates. |
| [`docs/HANDOVER_TSECBENCH_V1.md`](docs/HANDOVER_TSECBENCH_V1.md) | Tsecbench v1 first local-agent evaluation handover: results (20000/23000), fixed defects, score gaps, code anchors. |
| [`docs/CLAUDE_IMPROVE_PROMPT.md`](docs/CLAUDE_IMPROVE_PROMPT.md) | Ready-to-paste goal prompt for the next improvement session. |
| [`docs/CLAUDE_DISPATCH.md`](docs/CLAUDE_DISPATCH.md) | Workstream split and milestones (historical planning input). |
| [`docs/LEAD_REVIEW_NOTES.md`](docs/LEAD_REVIEW_NOTES.md) | Pre-integration review notes and git hygiene actions. |
| [`CHANGELOG.md`](CHANGELOG.md) | Notable changes per version. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Scope, secrets/no-historical-data rules, test requirements, PR checklist. |

## Status

- **Current state:** implementation in progress. No live Tsecbench v2 benchmark pass is claimed
  here. Authoritative per-requirement status, commands run, and remaining blockers live in
  [`docs/IMPLEMENTATION_STATUS.md`](docs/IMPLEMENTATION_STATUS.md).
- **Evidence levels** (`LOCAL_MOCK_PASS`, `LIVE_MODEL_PASS`, `DOCKER_BUILD_PASS`,
  `PLATFORM_E2E_PASS`) are defined in [`docs/TESTING.md`](docs/TESTING.md); only the status
  ledger may claim a level, and only with attached commands/output.
- **Not yet verified / blocked items** are listed explicitly in the status ledger (for example:
  real Tsecbench v2 API contract once `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` are injected, live
  model smoke with a valid `LLM_API_KEY`, the Docker image build and size gate, and pushing the
  repository/release to GitHub). Do not read passing mock tests as passing the live benchmark.

## License

MIT — see [`LICENSE`](LICENSE).
