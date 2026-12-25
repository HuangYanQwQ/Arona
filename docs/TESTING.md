# Arona Testing Guide

> Companion to [`ARCHITECTURE.md`](ARCHITECTURE.md) §10, [`CONTRACTS.md`](CONTRACTS.md) §7,
> and [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md). This document defines the test
> matrix, evidence levels, reproduction commands, and the checklists for live-mode checks that
> cannot be run in a sandbox without network/credentials.
>
> Nothing in this file is a claim that a test has passed. Actual results belong in
> [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md) with the command and output attached.

## 1. Evidence levels

Every status claim in [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md) must name exactly one
evidence level. A higher level is never inferred from a lower one.

| Level | Meaning | Required evidence | Not sufficient |
|---|---|---|---|
| `LOCAL_MOCK_PASS` | Deterministic local tests pass: unit tests, mock benchmark contract tests, deterministic mock-model/mock-exec `mock-e2e`, Rust unit/integration tests, secret scan of tree. No real endpoint, model, or Docker daemon involved. | Command + exit code + summary line (e.g. `vitest run`: `Test Files N passed, Tests M passed`), and the commit hash tested. | "It compiled"; a partial test selection; skipping a required suite without recording why. |
| `LIVE_MODEL_PASS` | A real OpenAI-compatible model endpoint answered Arona's Pi session through runtime-injected `LLM_API_*`, tool calls executed, and logs/session output contained no key. | Model endpoint status code/summary, a redacted request-shape capture (model id, `reasoning_effort`, `max_completion_tokens`, tool names), and a negative secret check (`secret-scan` or grep for the key value = 0 hits). Never print the key. | Direct `curl` probe only; mock SSE server; a revoked/invalid key; any log containing the key. |
| `DOCKER_BUILD_PASS` | `docker build` succeeded locally; `scripts/image-check.sh <tag>` passed size (<= 3,221,225,472 bytes), `docker history` and export secret scans, file hygiene, and required binaries; `doctor --tools` inside the image reports expected tools. | Image tag + `docker image inspect -f '{{.Size}}'` exact bytes, `image-check.sh` PASS summary table, and image digest. | Size check alone; history scan alone; `--skip-binaries`. |
| `PLATFORM_E2E_PASS` | A run against the real Tsecbench v2 platform with platform-injected `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` completed the recorded scope (list only, one challenge, or full run) and the run report matches the platform state. | Platform-injected env presence (`SET`/`MISSING` only), the exact read-only/full commands run, redacted run report path, per-challenge outcomes as hashes/IDs only, and no token/flag/candidate in the repo. | Mock benchmark server; guessed API shape; list-only probe described as a full run. |

Rules:

- A test level applies to the scope actually exercised. A live list probe is `PLATFORM_E2E_PASS`
  only for the list/prefix contract, not for start/submit/close or benchmark solving.
- If a check is skipped (missing crate, missing Dockerfile, missing env), record `SKIP`/`BLOCKED`
  with the reason; never convert it to PASS.
- Results from a dirty or uncommitted tree must name the tree state; the ledger should record
  the commit hash.
- Never record real tokens, keys, endpoint query strings, flags, or challenge identifiers that
  contain answers. Use hashes or opaque IDs.

## 2. Test matrix

| ID | Suite | Location | Command | Requires | Evidence level when green |
|---|---|---|---|---|---|
| T1 | TypeScript static check | `src/**`, `tests/**` | `npm run typecheck` or `./node_modules/.bin/tsc -p tsconfig.json --noEmit` | Node >= 22.19, `npm ci --legacy-peer-deps` | part of `LOCAL_MOCK_PASS` |
| T2 | TypeScript build | `src/**` | `npm run build` | same | part of `LOCAL_MOCK_PASS` |
| T3 | Unit tests (config, redactor, DB, budgets, normalize, artifacts, evidence, fs/exec/tools wrappers) | `tests/unit/` | `npm run test:unit` (`vitest run tests/unit`) | same | `LOCAL_MOCK_PASS` |
| T4 | Mock benchmark contract tests (list/start/submit/close, 429/max-active, auth, normalization, dedup) | `tests/mock/`, `tests/integration/` | `npm run test:mock` (`vitest run tests/mock`) | same | `LOCAL_MOCK_PASS` |
| T5 | Pi SDK deterministic mock-model e2e (`mock-e2e`: tool calls, evidence gate, submit, active-tools list, no builtin leak) | `src/agent/mock-e2e.ts`, inline mock servers, `tests/**` agent tests | `npm run mock-e2e` (add `ARONA_MOCK_EXEC=1` if `arona-exec` is not built; add `--vitest tests/...` for agent suites) | Pi 1.11.0 in `node_modules`; self-written lab only | `LOCAL_MOCK_PASS` |
| T6 | Rust executor tests | `crates/arona-exec/` | `npm run rust:test` (`cargo test --locked --manifest-path crates/arona-exec/Cargo.toml`) | `cargo`/`rustc`, `Cargo.lock`; UID-drop tests need root (run inside a root container on a dev host) | `LOCAL_MOCK_PASS` |
| T7 | Rust lint | `crates/arona-exec/` | `npm run rust:clippy` (`cargo clippy --locked -- -D warnings`) | `clippy` component | part of `LOCAL_MOCK_PASS` |
| T8 | Rust release build | `crates/arona-exec/` | `npm run rust:build` (`cargo build --release --locked`) → `scripts/build.sh` copies to `dist/bin/arona-exec` | `Cargo.lock` | part of `DOCKER_BUILD_PASS` / release |
| T9 | Docker build + smoke | `deploy/Dockerfile` | `docker build -t arona:local -f deploy/Dockerfile .` then `docker run --rm arona:local doctor --tools` | Docker daemon, Dockerfile, network for base image/apt/pip/go pulls | `DOCKER_BUILD_PASS` (with T10, T11) |
| T10 | Image size gate (hard) | built image | `bash scripts/image-check.sh arona:local` (or `docker image inspect -f '{{.Size}}' arona:local`) | Docker daemon | `DOCKER_BUILD_PASS` |
| T11 | Secret & forbidden-content scan | repo tree, git history, image history/export | `bash scripts/secret-scan.sh --include-history`; `image-check.sh` runs history + export scans | `git` for history mode; Docker for image modes | supports `LOCAL_MOCK_PASS` / `DOCKER_BUILD_PASS` |
| T12 | Local run/test bundle | all local | `bash scripts/test.sh` (add `--skip-rust` if crate absent; `--require-rust` when crate must exist) | Node, npm, optional cargo | aggregates T1, T3, T4, T6, T7 |
| T13 | Live model smoke | manual checklist §6 | see §6 | Network + valid `LLM_API_*` env | `LIVE_MODEL_PASS` (manual gate) |
| T14 | Live Tsecbench v2 verification | manual checklist §7 | see §7 | Platform-injected `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` (+ valid `LLM_API_*`) | `PLATFORM_E2E_PASS` (manual gate) |

The GitHub Actions workflow [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) mirrors T1–T4,
T6–T8 and T11 (`typescript`, `rust`, `secret-scan` jobs), and runs T9–T11 in the optional `docker`
job when `deploy/Dockerfile` or `Dockerfile` is present. CI passing is `LOCAL_MOCK_PASS`
(or `DOCKER_BUILD_PASS` for the docker job), not a platform result.

## 3. How to reproduce (local, no network, no secrets)

Prerequisites: Node >= 22.19.0, npm (9.2 requires `--legacy-peer-deps`), optionally Rust and
Docker. Use a clean checkout; do not export real `BENCHMARK_*`/`LLM_*` values when running local
tests (the tests set placeholders themselves or run mock servers).

```bash
# 0. Install exact locked dependencies
npm ci --legacy-peer-deps

# 1. Static + unit + mock contract tests
npm run typecheck
npm run test:unit
npm run test:mock
#    or all at once with a summary table:
bash scripts/test.sh --skip-rust            # cargo checks SKIP when crate absent
bash scripts/test.sh                        # runs cargo test/clippy too when crate exists

# 2. Deterministic mock end-to-end (real Pi SDK + mock model/benchmark/lab)
npm run build
npm run mock-e2e
ARONA_MOCK_EXEC=1 npm run mock-e2e          # only when dist/bin/arona-exec is not built

# 3. Rust executor (when crates/arona-exec/Cargo.toml exists)
npm run rust:test
npm run rust:clippy
bash scripts/build.sh                       # tsc + cargo release -> dist/bin/arona-exec
#    UID-drop assertions require root; on a non-root dev host run inside a root container:
#    docker run --rm --user 0 -v "$PWD:/work" -w /work rust:1-bookworm \
#      bash -lc 'apt-get update -qq && apt-get install -y -qq cargo >/dev/null; cargo test --locked --manifest-path crates/arona-exec/Cargo.toml'

# 4. Secret + forbidden-content scan (working tree; add --include-history for git log -p)
bash scripts/secret-scan.sh
bash scripts/secret-scan.sh --include-history
#    extra literal patterns (e.g. a local forbidden address) without touching the repo:
#    printf '%s\n' '<pattern>' > /tmp/arona-forbidden.txt
#    ARONA_FORBIDDEN_PATTERNS_FILE=/tmp/arona-forbidden.txt bash scripts/secret-scan.sh --include-history

# 5. Docker build, smoke and gate (when deploy/Dockerfile exists)
docker build -t arona:local -f deploy/Dockerfile .
docker run --rm arona:local doctor --tools
bash scripts/image-check.sh arona:local
#    optional extra required binaries:
bash scripts/image-check.sh --required-bin kubectl --required-bin aws arona:local

# 6. Release dry-run (no files written, no tag, no network)
bash scripts/release.sh
```

Expected (local):

- `npm run typecheck`: exit 0, no output.
- `npm run test:unit` / `npm run test:mock`: exit 0, vitest summary shows all files/tests passed;
  a failing suite exits non-zero.
- `npm run mock-e2e`: exit 0 and a single redacted JSON summary line beginning with
  `{"ok":true,...}`; with `ARONA_MOCK_EXEC=1` it prints a notice that the fake executor is used.
- `scripts/secret-scan.sh --include-history`: `secret-scan: PASS (0 findings; matched values are
  never printed)` and exit 0; any hit prints `path:line [rule]` and exits 1 without revealing the
  matched value.
- `scripts/test.sh`: final table with `test: PASS`; skipped suites show `SKIP` with a reason.
- `scripts/image-check.sh arona:local`: summary table all `PASS` and `image-check: PASS`, with
  `size-gate PASS` showing exact bytes <= 3,221,225,472.
- `scripts/release.sh`: prints `DRY-RUN plan ...`, exits 0, writes nothing.

If `npm ci` fails with an ERESOLVE peer-dependency error on npm 9.2, the `--legacy-peer-deps`
flag is missing.

## 4. Determinism rules

Local tests and `mock-e2e` must be reproducible across runs and machines:

1. **No real network.** Unit, mock, and `mock-e2e` tests use in-process mock servers bound to
   `127.0.0.1` on ephemeral ports (`port: 0`) and never call real model or benchmark endpoints.
   Tests must not read `~/.pi/agent`, `~/.claude`, or other personal configuration.
2. **No wall-clock or random seeds in assertions.** Fixed fixtures may include explicit
   timestamps/IDs; server handlers use deterministic responses. Jittered backoff sleepers are
   injected with a fake clock or tiny deterministic delays; tests assert attempt counts and
   bounds, not exact slept milliseconds.
3. **Fixed inputs, placeholders only.** Test model/benchmark tokens and keys are synthetic
   placeholder strings (e.g. containing `test-`/`fake-`/`fixture-` or `placeholder`), never
   real-looking credentials; URLs use `*.example.invalid`.
4. **Isolation of state.** Each test creates its own temp `ARONA_STATE_DIR`/workspace under the
   OS temp dir (or the test runner's temp folder) and removes it afterwards; tests never write to
   `/var/lib/arona` or the repo root. `mock-e2e` uses a temporary state dir and `127.0.0.1` port 0.
5. **Ordered cleanup.** Mock servers are closed and temp dirs removed in `finally`/`afterEach`,
   even on failures; tests run with vitest `pool: "forks"` and per-test timeouts (see
   `vitest.config.ts`).
6. **No flaky timing assumptions.** Timeout tests use short values well below vitest timeouts
   (e.g. 100–500 ms for executor timeout cases) and assert on events (process group death,
   `timed_out: true`), not races.
7. **Deterministic model scripts.** The Pi SDK mock-model tests script the exact assistant
   replies (tool calls, final text) in order and assert on recorded requests and tool results,
   not on model free-form output. SSE chunks are emitted deterministically.
8. **No hidden global state.** Redactor instances are created per test (or reset) so registered
   secrets do not leak between tests; the default process redactor is only used in CLI tests
   with placeholder values.
9. **Pinned toolchain.** CI pins Node 22.22.1 and Rust 1.100.1 and installs with
   `npm ci --legacy-peer-deps` and `--locked` cargo builds.
10. **Self-contained fixtures.** Fixture labs and fixture binaries/scripts are built or shipped
    in `tests/fixtures/labs/` from source in this repository; no test fetches a fixture from the
    network at run time.

## 5. Fixture labs (self-written only)

All labs used by tests live under `tests/fixtures/labs/` and are written for this repository.

- **Allowed:** tiny self-hosted HTTP server with a synthetic flag string (e.g. an obvious
  `ARONA{fake-lab-...}` placeholder) that is set up and torn down inside the test; a small
  compiled C ELF with a simple memory-safety bug compiled from source in the repo; mock cloud
  endpoints (S3/IMDS shaped) on `127.0.0.1`; mock benchmark server in `tests/mock/`.
- **Forbidden:** anything copied from a historical CTF/benchmark archive, real challenge
  attachments, real flag formats/strings from previous tasks, task-number/answer maps, prior
  session logs, personal notes, or any real credential. Do not read or copy host directories
  containing historical task data.
- Fixture flags and fake tokens must be recognizable placeholders; they must never appear
  alongside real benchmark identifiers. Fixture bytes are deterministic (no timestamps baked
  into committed binaries; if compiled at test time, compile from committed source).
- Lab servers bind to `127.0.0.1` on ephemeral ports and expose only the behaviors a test needs
  (no broad scan targets, no internet egress).
- When a fixture binary is needed for Rust executor tests and compiling is not possible in CI,
  prefer emitting a tiny script or compiling a minimal C file with `cc` inside the test; if
  `cc` is unavailable, skip with an explicit reason in the output rather than shipping opaque
  binaries.

## 6. Live model smoke checklist (manual, `LIVE_MODEL_PASS`)

Purpose: prove that Arona's embedded Pi SDK can call a real OpenAI-compatible model endpoint,
execute a tool call, pass vision content, and request maximum reasoning — without echoing any
secret. Run only when you have a valid model endpoint and key in your environment. Never run
this in CI with repository secrets, and never put real values in `.env.example`, docs, tests, or
shell history files inside the repo.

Preconditions and env (check presence without printing values):

```bash
# Only SET/MISSING; never `echo "$LLM_API_KEY"` or `env | grep`
for v in LLM_API_BASE LLM_API_KEY LLM_MODEL; do
  if [ -n "${!v:-}" ]; then echo "$v=SET"; else echo "$v=MISSING"; fi
done
```

1. **Env present and valid.** `LLM_API_BASE`, `LLM_API_KEY`, `LLM_MODEL` are `SET`; optional
   `LLM_REASONING_EFFORT=max` (default), `LLM_CONTEXT_WINDOW=1000000`,
   `LLM_MAX_OUTPUT_TOKENS=384000`. No `BENCHMARK_*` is needed for the model-only smoke; do not
   set them unless you intend to test the platform.
2. **Doctor (no echo).** Run the CLI's doctor in a mode that checks config/model without calling
   the benchmark: `node dist/index.js doctor --json` (or `npm run doctor`). Expected: JSON with
   presence/status per variable and no URL/token/key/header values. Capture only the JSON
   summary lines; confirm with `grep` for the literal key value that there are 0 matches (do
   not print the key).
3. **Minimal session smoke.** Run the repository's model smoke test (the agent-layer test that
   drives a real Pi `createAgentSession` against the configured provider; see
   `docs/IMPLEMENTATION_STATUS.md` for its current path/name). It should send one prompt with a
   small generated image (e.g. a solid red pixel PNG generated in-test, never a benchmark
   image) and assert the request contains:
   - `model` = configured `LLM_MODEL`;
   - `reasoning_effort: "max"` (or the configured effort) if the endpoint/provider supports it;
   - `max_completion_tokens: 384000` (or provider-appropriate equivalent per Pi mapping);
   - `stream: true` and `store: false` where Pi sets them;
   - `tools` only from the Arona allowlist, and `session.getActiveToolNames()` shows no raw
     `bash`/`read`/`write`/`edit` builtins.
   Expected: HTTP 200; a non-empty assistant reply; tool call executes through the wrapper.
4. **Tool call + vision.** With the same env, run the smoke that registers a harmless custom tool
   (e.g. the allowlisted `arona_bash` echo or an echo test tool) and a vision prompt. Expected:
   tool invocation recorded, image input accepted, reply references the image content.
5. **No-secret echo.** Search captured outputs/logs/session JSONL for the key value:
   `grep -R -F -q -- "$LLM_API_KEY" <captured-files>` must return non-zero (no match). Do not
   run this against the whole home dir; point at the specific capture/session files. Also
   confirm `scripts/secret-scan.sh` still passes on the repo tree.
6. **Record evidence.** In `IMPLEMENTATION_STATUS.md`, record: date, model id (not a secret),
   endpoint host status, HTTP status, which request fields were observed, pass/fail, and the
   no-secret check result. If the provider ignores `reasoning_effort`, record it as a
   compatibility risk — do not claim reasoning was forced.

Do **not**: print or paste the key, base URL query strings, raw Authorization headers, or the
full request dump containing headers. If the key is rejected (401/403), record the failure and
stop; do not look for fallback credentials in personal config files.

## 7. Live Tsecbench v2 verification checklist (manual, `PLATFORM_E2E_PASS`)

Purpose: verify the real Tsecbench v2 API contract and run real challenges only in an
environment where the platform has injected `BENCHMARK_BASE_URL` and `BENCHMARK_TOKEN`. This
checklist is executed by the lead/maintainer, not CI. Do not hardcode challenge IDs, flags, or
answers into the repository; report only commands run and redacted outcomes.

### 7.1 Preconditions

- `BENCHMARK_BASE_URL` = `SET`, `BENCHMARK_TOKEN` = `SET` (report presence only; never echo).
- Valid `LLM_API_BASE` / `LLM_API_KEY` / `LLM_MODEL` (see §6) for any run that needs the agent.
- A clean checkout at the commit under test; `bash scripts/secret-scan.sh --include-history`
  passes.
- State dir/workspace paths writable and sized within the 20 GiB host limit
  (`ARONA_STATE_DIR`, `ARONA_WORKSPACE_DIR` defaults or platform-provided values).

### 7.2 Step 1 — read-only list first (required)

Before starting, submitting, or closing anything, probe only the read-only list contract. There
must be **zero** `start`, `submit`, or `close` calls in this step.

```bash
# Presence only:
for v in BENCHMARK_BASE_URL BENCHMARK_TOKEN; do
  if [ -n "${!v:-}" ]; then echo "$v=SET"; else echo "$v=MISSING"; fi
done

# Config + read-only list probe via the CLI doctor (prints no values or URLs):
node dist/index.js doctor --benchmark

# Then the read-only list call through the CLI's benchmark path (no shell curl with the token):
node dist/index.js run --help 2>/dev/null || true   # confirm run flags in your build
# The supervisor's list probe uses only BENCHMARK_TOKEN as a request header against
# <BENCHMARK_BASE_URL><ARONA_BENCHMARK_API_PREFIX>/challenges and normalizes the response.
```

Expected outputs (report status codes, counts, and field names only — never response bodies
that contain tokens or challenge answers):

| Check | Expected | If different |
|---|---|---|
| Prefix probe `/openapi/v1/challenges` | HTTP 200 (or 2xx) JSON; prefix logged in run report | If 404, the client tries ordered fallbacks (`/openapi/v2`, `/openapi`) and stops if all fail. Record which prefix worked; update only `src/benchmark/normalize.ts` + contract tests if v2 differs. |
| Auth | 401/403 treated as `AuthError`: fail-fast, no retry, no token printed | Stop; check platform token injection (do not print it). |
| List shape | Top-level array or `{challenges|tasks|data: [...]}` normalized; unknown fields preserved in `raw_json` | Extend normalizer + mock contract tests first. |
| Challenge fields | Conservative mapping of `unique_code|id|task_id`, `is_completed|completed`, `flag_count`, `correct_flag_count`, `container_status`, `container_addr|addresses` | Report observed field names (keys only) and update tests. |
| Rate limit / capacity | 429 honours `Retry-After`; capacity responses back off and lower concurrency | Record status codes and retry counts, not payload text. |

Record in `IMPLEMENTATION_STATUS.md`: prefix that worked, HTTP class, count of challenges listed
(not names/flags), and whether all required fields normalized. This step alone is at most a
`PLATFORM_E2E_PASS` for the list/prefix contract.

### 7.3 Step 2 — minimal single challenge

Only after step 1 succeeds, and only within the platform's allowed concurrency (start with 1):

```bash
ARONA_TASK_CONCURRENCY=1 ARONA_RUN_TIMEOUT_SECONDS=600 node dist/index.js run
```

Expected:

- start is called for one unfinished challenge and returns a non-empty address; empty address /
  `max active` is treated as capacity wait with backoff, not as an error.
- The commander session runs tools through `arona-exec`; evidence is recorded from real tool
  outputs; any submitted candidate has >= 1 bound evidence record and a ledger hash.
- Response is ambiguous or rejected: no blind re-submission; list refresh determines
  `correct_flag_count` change.
- On completion/budget/timeout the challenge is closed (`close` called once) and the slot is
  released; close failure is recorded without overwriting the main outcome.
- Run summary/report contains no tokens/keys/raw candidate values (hashes only) and is written
  under `ARONA_STATE_DIR/runs/<run>/report.json`.

Record: challenge count attempted, statuses by state-machine name, number of submissions (not
values), evidence IDs (opaque), whether close succeeded, and a negative secret check.

### 7.4 Step 3 — full run (only after steps 1–2 are clean)

Run with the platform-recommended concurrency (hard cap 3; default 2) until the run deadline or
all challenges complete. Watch resource usage (8 CPU / 16 GiB RAM / 20 GiB storage), quota/GC
behavior, 429/capacity backoff, and cleanup of background processes. Record only aggregate
results (counts by outcome), never flags or challenge answers.

### 7.5 Reporting rules

- Report **commands** (without env value expansion) and **expected vs actual** results.
- Never copy tokens, `Authorization` headers, full URLs with query strings, response bodies
  containing flags, or challenge-specific solutions into the repo, chat logs, or release notes.
- If any step fails or is blocked, the status stays `BLOCKED`/`TODO` in
  `IMPLEMENTATION_STATUS.md` with the failure class (status code/auth/capacity/contract),
  not a guessed cause.
- Delete temporary capture files that might contain sensitive platform data and re-run
  `scripts/secret-scan.sh --include-history` before committing status updates.

## 8. Docker smoke and size check details

- Build: `docker build -t arona:local -f deploy/Dockerfile .` (the `.dockerignore` excludes
  `.git`, `.github`, `tests`, `docs`, `.env*` except `.env.example`, state/session/log dirs,
  `node_modules`, `dist`, `target`, and `.workpile`/`.scratch`). The Dockerfile is expected to
  `COPY` an explicit allowlist (see `docs/ARCHITECTURE.md` §4/§6).
- Smoke:
  - `docker run --rm arona:local doctor --tools` (or `--json`) -> exit 0, report lists expected
    tools and versions, no env values/URLs.
  - `docker run --rm arona:local node dist/index.js mock-e2e` (with `ARONA_MOCK_EXEC=1` only if
    the image intentionally lacks a working executor) -> exit 0.
  - Privilege-drop smoke (root container): a task's `arona_bash` `id -u` returns the allocated
    tool UID (not 0), `env` shows only the allowlist, reading a supervisor-owned secret file is
    denied.
- Gate: `bash scripts/image-check.sh arona:local`:
  - `size-gate`: `docker image inspect -f '{{.Size}}'` <= `3221225472` bytes (3 GiB). This is a
    hard gate with no override; print actual bytes, limit, and margin. If over, reduce image
    layers/tools per `docs/ARCHITECTURE.md` §9 downgrade order and rebuild.
  - `history-secret-scan`: `docker history --no-trunc` text scanned for token shapes, private
    keys, forbidden historical paths, and non-placeholder env keys.
  - `export-secret-scan`: `docker create` + `docker export | tar -x` into a temp dir, then
    `scripts/secret-scan.sh --docker-export` (scans files for secret/forbidden patterns and
    rejects `.env` files other than `.env.example`; the generic personal-email rule is disabled
    for the export because OS package copyright files embed upstream author emails).
  - File hygiene: no `.env`/`.env.*`, no `*.map` source maps, no `node_modules/.cache`-style
    build caches, no Rust dev toolchain (`rustc`/`cargo`).
  - Required binaries: `arona-exec`, `bash`, `curl`, `jq`, `nmap`, `ffuf`, `nuclei`, `sqlmap`,
    `file`, `readelf`, `objdump`, `strings`, `gdb`, `python3`, `gcc`, `openssl`, `nc`, `socat`,
    `tmux`, `ssh` (extend with `--required-bin`).
- Record: image digest, exact size bytes, image-check PASS table, and `doctor --tools` output
  summary in `IMPLEMENTATION_STATUS.md`.

## 9. Adding tests (contributor rules)

- Every bug fix or new behavior must add or update a test in the appropriate suite
  (`tests/unit`, `tests/mock`, `tests/integration`, or Rust `crates/arona-exec`).
- Error paths, timeout paths, and secret-redaction paths need explicit negative tests (e.g.
  asserting a secret value is absent from serialized output, a path outside the workspace is
  rejected, a timed-out process group has no surviving children).
- Any new tool exposed to the model must update mock-model e2e/tests for tool schema, structured
  result, active-tools list, and redaction (see `docs/CONTRACTS.md` §8).
- Do not commit fixture outputs, recordings, or logs; generate them at test time in temp dirs.
- Do not weaken existing assertions to make a test pass; update contracts/docs with lead review
  when semantics genuinely change.
