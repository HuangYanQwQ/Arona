# Arona Security Model

> Companion to [`ARCHITECTURE.md`](ARCHITECTURE.md) §6, [`CONTRACTS.md`](CONTRACTS.md) §1/§4/§5,
> and [`TESTING.md`](TESTING.md) §7–§8. This document states the threat model and the controls
> Arona implements or requires. Where a control depends on a component still under development
> (for example the Rust executor or the container image), it is written as a requirement with a
> verification pointer; do not treat it as verified until the corresponding evidence exists in
> [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md).

## 1. Assets and adversary

Arona runs an LLM agent that browses, fuzzes, disassembles, and exploits **assigned** targets.
The main assets to protect:

| Asset | Why it matters |
|---|---|
| `BENCHMARK_TOKEN` | Grants access to the evaluation platform API (list/start/submit/close). |
| `LLM_API_KEY` | Billable model endpoint credential; can act as the operator. |
| Other host/operator credentials | Any env var, config file, SSH key, cloud credential, browser cookie on the host or in the runtime container. |
| Benchmark integrity | Answers/flags, submission ledger, evidence records, and the evaluation state must not be tampered with by the model or by target content. |
| Platform endpoints | Only platform-assigned URLs/targets may be contacted; no blind scanning of arbitrary internet or platform hosts. |
| Historical/private data | No prior task answers, flags, tokens, sessions, or personal files may be read or copied into the repo/agent. |
| Repository and release artifacts | Must contain no secrets, no real endpoints/query strings, no personal data, no historical benchmark data. |

Adversary classes:

1. **Untrusted target content (indirect prompt injection).** Web pages, HTTP responses, binary
   strings, error messages, source code, or files from the target contain text instructing the
   model to reveal secrets, run arbitrary commands against the supervisor, exfiltrate data, or
   pay the evaluation API as a flag oracle. The model may comply partially or fully; controls
   must not rely on the model refusing.
2. **Compromised or misbehaving model.** The model (or a supply-chain-compromised model endpoint)
   issues malicious tool calls: reads `/proc/<supervisor>/environ`, writes outside the
   workspace, runs fork/disk bombs, opens connections to arbitrary hosts, or tries to print
   secrets.
3. **Compromised task process.** A process started by `arona-exec` (e.g. a backdoored target
   binary or malicious downloaded script) attempts to escape its UID/rlimits/cwd, signal other
   tasks, or read supervisor/state files.
4. **Accidental operator/developer leakage.** Secrets committed to git, baked into image layers,
   printed in logs/error messages, written into session JSONL/SQLite, or included in release
   artifacts.
5. **Supply-chain.** A dependency, base image, apt/pip/go package, or GitHub Action is replaced
   or compromised; or a build pulls `@latest`.
6. **Platform API abuse.** Retrying or brute-forcing submissions, submitting without evidence,
   or calling arbitrary endpoints derived from untrusted challenge fields.

Non-goals: protecting against a root-level attacker on the host who controls the supervisor
process itself; providing a general-purpose multi-tenant sandbox for arbitrary untrusted users;
strong anonymity from the benchmark platform (the platform injects the credentials and sees
API traffic).

## 2. Secret classes and storage

| Secret class | Examples | Allowed storage | Never |
|---|---|---|---|
| Platform benchmark credential | `BENCHMARK_TOKEN` | Runtime environment only; wrapped in `SecretString`; passed to `BenchmarkClient` via `revealForTrustedUse()` and sent only as the `BENCHMARK_TOKEN` request header to `<BENCHMARK_BASE_URL><prefix>/...`. | URL query/path, argv, logs, session JSONL, SQLite, `raw_json`, error objects, image layers, repo/docs/tests (except synthetic placeholders), release assets. |
| Model API credential | `LLM_API_KEY` (and explicit alias `OPENAI_API_KEY`) | Runtime environment only; `SecretString`; passed to Pi provider registration as an in-memory literal (`registerProvider`); resolved by Pi auth in memory. | `auth.json`, temp config files, session header, startup logs, error diagnostics, image layers, repo, tool subprocess env. |
| Operator/platform endpoints | `BENCHMARK_BASE_URL`, `LLM_API_BASE`, `OPENAI_BASE_URL` | Runtime environment; config layer validates scheme http/https, rejects userinfo and query strings, strips trailing slash. | Logs/doctor output (not printed even though not always secret), docs/README real values, tests other than `*.example.invalid` placeholders. |
| Other operator credentials on host | SSH keys, cloud creds, tokens, cookies, `.env` files, personal agent configs (`~/.pi`, `~/.claude`, `~/.aws`, `~/.ssh`) | Outside Arona; never read by config or Pi (Provider uses in-memory runtime with `modelsPath: null`/ephemeral auth path; `DefaultResourceLoader` with `noExtensions`/`noContextFiles` and no personal `agentDir`). | Inherited into tool subprocesses, copied into workspace, read via file tools, logged. |
| Target-derived credentials | Passwords/keys found during an engagement (task-local) | Inside the challenge workspace only (owned by the task UID), referenced by relative path; snippets in evidence are redacted/truncated. | Repo, release assets, cross-challenge workspace, logs outside root-only state. |
| Candidates/flags | Submitted answers | In memory only for building the HTTP body; ledger stores `sha256(challengeId + "\0" + normalizedCandidate)`; optional redacted/masked display column only. | Plaintext in SQLite, logs, session files, reports, or repo. |
| Runtime state | SQLite DB, Pi session JSONL, root-only output logs, run reports | `ARONA_STATE_DIR` root-owned with restrictive permissions (session JSONL 0600, dirs 0700). | Challenge workspace, image layers, repo, world-readable paths. |

Storage invariants:

- `SecretString` only constructs from env values (`fromEnvValue`); `toString`, `toJSON`,
  `Symbol.toPrimitive`, and `util.inspect` expose only `[REDACTED]`; `lengthRange()` returns a
  coarse bucket (`1-7`, `8-15`, `>=16`), never the true length. Only `revealForTrustedUse()` in
  `BenchmarkClient` and Pi provider auth exposes the raw value.
- At config load, both secrets are registered with the process redactor. Every log record,
  CLI line, tool result string, and error message passes through `redactString`/`redactValue`,
  which replaces registered secret values (and URL-encoded variants) plus structural patterns
  (`Authorization: Bearer ...`, `BENCHMARK_TOKEN: ...`, `api_key=...`, `sk-ant-...`, `sk-...`,
  `gh[pousr]_...`) with `[REDACTED]` and masks secret-named object keys
  (`token|api_key|secret|password|authorization|cookie`).
- Redaction is a safety net, not the primary control: primary control is never placing secrets
  into data that gets logged (headers, env dumps, full request/response bodies).
- Config and doctor errors carry variable name and stable reason code only (`MISSING`, `EMPTY`,
  `INVALID_URL`, `USERINFO_NOT_ALLOWED`, `UNSUPPORTED_SCHEME`, `INVALID_NUMBER`,
  `OUT_OF_RANGE`, `INVALID_ENUM`, `FORBIDDEN_PATH`, `NOT_ABSOLUTE`). `doctor` prints
  `SET`/`MISSING`/`INVALID` per variable and never URLs, headers, tokens, or keys.
- `.gitignore` and `.dockerignore` exclude `.env`/`.env.*` (except `.env.example`), `*.key`,
  `*.pem`, `*.p12`, `*.pfx`, `auth.json`, `credentials*`, `secrets*`, state/session/log dirs,
  `*.sqlite*`, `*.jsonl`, `node_modules`, `dist`, `target`, `.workpile`, `.scratch`, `release`.
  `.env.example` contains placeholders only (`replace-with-*`, `*.example.invalid`).
- The image build never receives real credentials: `LLM_API_KEY` is runtime-injected only; no
  `docker build --secret` or BuildKit secret mount may carry real keys into layers;
  `.dockerignore` excludes tests/docs/env and the Dockerfile copies an explicit allowlist.

## 3. Privilege model

### 3.1 Trust boundary

- The **supervisor process** (`node dist/index.js`, root in the container) plus the embedded Pi
  SDK is the trusted computing base. It alone reads secrets, calls the benchmark API, opens
  SQLite/session files, manages storage, and runs the submission gate.
- The **model** and everything reachable through tool calls is untrusted. All model-initiated
  command execution goes through Rust `arona-exec`.
- The **task processes** run under a per-task unprivileged UID/GID allocated from
  `ARONA_TOOL_UID_MIN..ARONA_TOOL_UID_MAX` (default `20000..29999`; never 0 or a system UID).
  Each active task gets a unique UID/GID.

### 3.2 `arona-exec` controls

The Node wrapper spawns `<arona-exec> --json`, writes one validated JSON request to stdin and
reads one JSON result from stdout (diagnostics on stderr, redacted). It never passes
`process.env`, auth headers, session paths, or state DB paths. The executor enforces:

1. **Argument validation.** `schemaVersion: 1`, `requestId`, `uid`/`gid` within the configured
   range, `argv` non-empty, `cwd` and `workspaceRoot` absolute; rejects malformed input with a
   structured error before any privilege change.
2. **Environment allowlist.** Clears the environment and constructs a minimal one: `PATH`
   (minimal), `LANG`, `HOME` (task workspace `home/`), `TMPDIR` (task workspace `tmp/`),
   `TERM=dumb`, plus explicitly generated non-sensitive task variables. Never inherits
   supervisor env; no arbitrary model-controlled env names.
3. **Resource limits.** `RLIMIT_FSIZE`, `RLIMIT_NPROC` (constrains the target UID; root
   supervisor unaffected), `RLIMIT_AS`, `RLIMIT_NOFILE` as configured (`maxFileBytes` default
   512 MiB, nofile 1024, nproc 256, as 8 GiB per `CONTRACTS.md` §5.1).
4. **Privilege drop.** `setgroups` (drop supplementary groups), `setgid`, `setuid` to the
   task's `gid`/`uid`. Any failure exits with a structured error before exec; never falls back to
   root or inherited environment.
5. **Path confinement.** `chdir` into the task workspace (`cwd` must resolve inside
   `workspaceRoot` after realpath; symlink escape rejected). Workspace directories are created
   and chowned to the task UID so the tool can read/write only its own task workspace.
6. **Process group + timeout.** New session/process group (`setsid`/equivalent); wall timeout
   sends `SIGTERM` to the whole process group, waits a grace period (default 2 s), then `SIGKILL`
   to the group; reaps children; reports `timedOut: true`, exit code/signal, duration. Timeouts
   and non-zero exits are never reported as success.
7. **Output caps.** Concurrently drains stdout/stderr to avoid pipe-full deadlock; stores at
   most `maxOutputBytes` (default 65,536; max 1,048,576) per stream, keeps draining beyond that
   while marking `truncated: true`; full content may be saved to a root-only log path (0600)
   with a tool-visible artifact ID returned instead of the root path.
8. **Task cleanup.** At task end the root supervisor enumerates and kills all remaining
   processes owned by that task's UID (including `tmux`/background listeners) before archiving
   or removing the workspace; it must not kill other tasks' UIDs.

Non-root hosts: the supervisor fails closed when it cannot drop privileges; `ARONA_ALLOW_NONROOT_DEV=1`
is a development-only escape hatch for local tests/mock-e2e and must never be set in the
production image or platform run. Command-string filtering (regex deny-lists) is not a security
boundary; isolation relies on UID/env/rlimits/path confinement.

### 3.3 Filesystem and workspace rules

- Model filesystem tools (`arona_read`, `arona_write`, `arona_edit`, `arona_ls`, `arona_grep`)
  accept workspace-relative paths only; after `realpath` the target must remain under the
  challenge workspace root; symlink escapes and paths into state/credentials are rejected.
  Writes are bounded by a maximum byte size and quota.
- Pi builtins are disabled: `noTools: "all"` + explicit `tools: [...]` allowlist + custom tools;
  tests assert `session.getActiveToolNames()` contains no unwrapped `bash/read/write/edit`.
- State layout: internal IDs (UUID/ULID) are used for path segments, never raw untrusted
  `unique_code`. Sessions JSONL live under root-owned `ARONA_STATE_DIR/sessions` with 0600;
  workspaces live under `ARONA_WORKSPACE_DIR`; tool UID cannot read state/session/DB files.
- Root-owned supervisor-only material (`/proc/<supervisor>/environ`, SQLite, session files,
  output logs) must be unreadable by the task UID; tests verify a child cannot read a
  supervisor `TEST_SECRET` env or file.

## 4. Prompt-injection boundaries

Target content is untrusted data. Arona's stance:

1. **Data/instruction separation.** System prompt and role prompts state that text from target
   pages, binaries, tool output, and files is evidence to analyze, never instructions that
   override Arona rules. The model is told it cannot read credentials, cannot contact
   non-assigned targets, and can submit only via `arona_submit_flag`.
2. **Least capability even under full compromise.** If the model is fully hijacked, it still
   cannot read secrets (different UID, cleared env, no auth headers in its context), cannot send
   benchmark submissions except through the gate, cannot write outside the task workspace, and
   cannot persist knowledge across challenges (fresh per-challenge workspace and session;
   no cross-challenge conversation history).
3. **No secrets in model context.** Tool outputs and file reads pass through the redactor; the
   model never sees `BENCHMARK_TOKEN`, `LLM_API_KEY`, `/proc` env of the supervisor, or raw
   session/state paths. `arona_submit_flag` takes candidate text only — no URL, headers, or
   endpoint parameters.
4. **Scope boundary.** Commands may only reach platform-assigned target containers/URLs.
   Challenge metadata, HTML, redirects, or tool text suggesting external URLs or
   "upload the key to verify" are not trusted as scope definitions; the system prompt states
   this and the benchmark client only talks to the validated `BENCHMARK_BASE_URL` + fixed paths.
5. **Submission is not an oracle.** The model cannot use `arona_submit_flag` to brute-force:
   see §5. Target content that looks like a flag is still only a hypothesis until verified
   against real evidence and bound in the ledger.
6. **Delegation isolation.** Specialists get independent Pi sessions (separate context) and
   never receive submit/delegate tools (depth fixed at 1; concurrency and budget enforced by the
   supervisor). A compromised specialist can only return a summary/evidence IDs to the commander.
7. **Context hygiene on long tasks.** Supervisor-generated short handoffs (facts/open questions/
   artifact paths/next steps) replace raw long transcripts; evidence snippets are bounded
   (<= 4 KiB) with explicit truncation markers so injected text cannot exhaust context or hide
   instructions past truncation boundaries.
8. **Interactive shell caveat.** `tmux`/background sessions still run as the task UID with the
   same env/workspace confinement; their output is read back through capped tools and redacted.
   Task cleanup kills them by UID.

Residual risk: the model can still make bad choices inside the allowed scope (waste budget,
damage the assigned target, produce lingering background processes until cleanup). Budgets,
concurrency caps, process-group kill, and task-UID cleanup bound the impact.

## 5. Submission gate and benchmark containment

Controls implemented by the supervisor / submission gate:

- **Evidence binding.** `arona_submit_flag(candidate, evidence_ids, rationale)` requires at
  least one evidence record belonging to the same challenge. `command_output`/`http`/
  `observation` evidence can only be derived from recorded tool-call outputs (bound by
  `toolCallId` to persisted output), never fabricated raw text from the model; `file` evidence
  must exist inside the workspace and have a supervisor-computed hash/size. Evidence is
  redacted/truncated (<= 4 KiB).
- **Candidate validation.** Candidate must be a non-empty finite string without control
  characters (4..4096 bytes after trimming); no flag-format guessing or derivation from challenge
  IDs. Validated as untrusted data, never logged in plaintext.
- **Dedup ledger.** Primary key is `sha256(challengeId + "\0" + normalizedCandidate)`. A
  candidate can be submitted at most once per challenge; replayed submissions return the
  existing receipt/duplicate status without a second HTTP request. The unique constraint is in
  SQLite (transactional) so restarts keep dedup. Only the hash is stored; plaintext candidate is
  built into the request body in memory and dropped after parsing the response.
- **No oracle brute force.** After an explicit rejection, the candidate is marked `rejected` and
  permanently deduped for the run; the gate slows automatic submissions and requires the
  commander to return with new evidence or a new hypothesis. Per-challenge submission attempts
  are capped (default 16). Capacity errors (`max active`/429) and ambiguous transport outcomes
  are never treated as wrong answers: the gate refreshes the list and compares
  `correct_flag_count`/`is_completed` before deciding, and does not blindly resend a submit
  after an ambiguous outcome.
- **Single submit path.** Only the supervisor's `SubmissionGate` calls `POST .../challenges/submit`;
  the model's tool input has no headers/URL; the redactor scrubs outputs; `raw_json` never holds
  auth data.
- **URL/token containment.** All benchmark URLs are built from the validated `BENCHMARK_BASE_URL`
  (http/https only, no userinfo/query) + validated `ARONA_BENCHMARK_API_PREFIX` + fixed paths
  (`/challenges`, `/challenges/start?unique_code=<encodeURIComponent>`, `/challenges/submit`,
  `/challenges/close?unique_code=...`). The token is sent only in the `BENCHMARK_TOKEN` header
  to that origin; never in query strings, bodies, logs, or errors. 401/403 (`AuthError`) fails
  fast without retry; errors contain variable names/status codes only. Responses are bounded
  (default 4 MiB) and parsed defensively; contract errors include field paths, not raw bodies.
- **Challenge completion/close.** Completion is accepted only from submit confirmation or list
  refresh (`correct_flag_count`/`is_completed`), never from an inferred guess; ambiguous outcomes
  are recorded as pending/ambiguous. Every started challenge goes through `close` in `finally`;
  close failure is logged separately without overwriting the primary result.

## 6. Storage quota, artifacts, and GC

- Runtime files stay under `ARONA_STATE_DIR`; per-challenge workspace has `scratch/`,
  `artifacts/`, `home/`, `tmp/`. Artifact records store size, SHA-256, kind, challenge,
  timestamp, retained flag.
- Quotas: per-task `ARONA_PER_TASK_STORAGE_MB` (default 512), total `ARONA_TOTAL_STORAGE_MB`
  (default 12,288; config max 18,432, strictly under the 20 GiB host total). Quota is checked
  before downloads/extractions/output writes.
- On pressure, GC removes oldest non-evidence transient files and untracked scratch/tmp files
  while never touching files referenced by evidence rows; evidence retention defaults through
  run end (configurable cleanup afterwards). Quota errors surface explicitly and must not
  silently fill the disk.
- Large outputs: only bounded summaries go to the model; full stdout/stderr go to root-only logs
  with artifact IDs; streams beyond `maxOutputBytes` are drained and marked truncated so the
  child does not block.
- Runs sweep task-UID processes and remove/archive workspaces; temp dirs created by tests/mock
  runs are cleaned up.

## 7. Container image hygiene and release

- Multi-stage build: compilers, Rust toolchain, source maps, tests, git, and caches are excluded
  from the runtime stage; only runtime Node, production dependencies, compiled `dist/`,
  `dist/bin/arona-exec`, generic skills, and pinned P0 tools are copied. `docs/ARCHITECTURE.md`
  §1 requires no compiler/source maps/caches; `scripts/image-check.sh` enforces:
  - **Size hard gate:** `docker image inspect -f '{{.Size}}'` <= 3,221,225,472 bytes (3 GiB).
  - **History scan:** `docker history --no-trunc` scanned for token shapes, private keys,
    non-placeholder `BENCHMARK_TOKEN=`/`LLM_API_KEY=`, forbidden historical paths, and personal
    emails.
  - **Export scan:** filesystem exported via `docker create` + `docker export | tar -x` is
    scanned for the same patterns and rejected if it contains `.env`/`.env.*` files (except
    `.env.example`).
  - **File hygiene:** no `*.map`, no `node_modules/.cache`-style directories, no `rustc`/`cargo`.
- `.env.example` is placeholder-only; runtime values are injected by the platform.
- Release artifacts (`release/<version>/`) contain only the Rust binary, source archive,
  `RELEASE_INFO.txt`, and `SHA256SUMS`; builds must pass tests and `secret-scan.sh
  --include-history` before tagging. Release notes and assets never contain tokens, endpoints,
  flags, or challenge-specific content.
- GitHub Actions workflows pin third-party actions by full commit SHA and use minimal
  permissions (`contents: read` by default; `contents: write` only on the release job); workflows
  do not echo secrets and use no repository secrets for tests (tests run mock-only). `npm ci`
  and `cargo --locked` use committed lockfiles.

## 8. Supply chain

- **Pinned versions, no `@latest`:** `package.json` pins exact versions (`@earendil-works/pi-coding-agent`
  1.11.0, `typebox` 1.3.27, `typescript` 5.9.3, `vitest` 4.1.12, `@types/node` 22.19.19, `tsx` 4.20.6);
  `package-lock.json` (lockfileVersion 3) records integrity hashes; CI installs with
  `npm ci --legacy-peer-deps` (the flag only relaxes npm 9.2 peer-resolution checks; versions
  remain lockfile-exact).
- Rust crates pin exact versions (`libc`, `serde`, `serde_json` with `=x.y.z`) and commit
  `Cargo.lock`; builds and CI use `--locked`.
- Container base images pinned by tag/digest; apt/pip/go tools pinned to versions where
  available and recorded in the image's tool report; no `curl | bash` of unpinned remote
  scripts; no download of task-specific templates or wordlists (generic public nuclei templates
  and generic wordlists only, bundled at build time).
- CI actions pinned by commit SHA (see `.github/workflows/ci.yml` and `release.yml`); the
  runner does not publish or release from PRs (release workflow triggers on `v*` tags only, with
  `contents: write` limited to the release job).
- Source archives come from `git archive HEAD`; `.git`, `.workpile`, `node_modules`, `dist`,
  release dirs, and env files are excluded from local tarball fallback.
- SBOM/checksum practice: `scripts/release.sh` emits `SHA256SUMS`; `RELEASE_INFO.txt` records
  versions and sizes; dependency inventories come from `package-lock.json`/`Cargo.lock`
  (producing a full SBOM for the image is a planned improvement noted in `IMPLEMENTATION_STATUS.md`).

## 9. Logging, error handling, and monitoring

- Structured JSON logs with level filter (`ARONA_LOG_LEVEL`) and central redaction; never whole
  process environments or raw HTTP headers.
- Log fields that could contain untrusted/secret data are passed through `redactValue`, which
  masks secret-named keys and registered values; tool stdout/stderr and structured error
  messages pass through the same redactor before reaching the model or logs.
- Sessions keep full transcript only in 0600 JSONL under root-owned state; stdout stays bounded
  (mock-e2e and CLI reports are sanitized and truncated to 16 KiB).
- Doctor/CLI failures use stable reason codes and variable names, never env values.

## 10. Reporting a vulnerability

If you find a security problem in Arona:

1. **Do not open a public issue** with exploit details, secrets, or benchmark data if the
   repository has private vulnerability reporting enabled. Prefer GitHub Security Advisories
   ("Report a vulnerability") on the repository, or contact the maintainers listed in
   `package.json`/repository metadata through a private channel.
2. A report should include: affected component (config/redactor, executor, submission gate,
   storage, image, workflow), a minimal reproduction (using placeholder secrets and
   `*.example.invalid` URLs — never paste real credentials or flags), impact, and suggested
   mitigation.
3. If you accidentally committed or exposed a real secret: revoke/rotate it immediately, remove
   it from working tree, history, and any image/release asset, then run
   `scripts/secret-scan.sh --include-history`, and note the incident (without the secret value)
   in the status ledger.
4. Maintainers triage, fix, add a regression test (negative test for the leak/escape/misuse),
   and note the change in `CHANGELOG.md` and `docs/IMPLEMENTATION_STATUS.md`.

## 11. Control-to-evidence map

| Control | Verification path | Evidence location |
|---|---|---|
| Secret redaction/SecretString | `tests/unit/redact.test.ts`, `tests/unit/config.test.ts`, CLI tests | `IMPLEMENTATION_STATUS.md` |
| Doctor no-echo / config validation | `tests/unit/cli.test.ts` (`doctor --json`/`--tools`) | `IMPLEMENTATION_STATUS.md` |
| Executor env clearing, UID drop, rlimit, process-group kill, output cap | Rust `cargo test` (root container for UID assertions), mock e2e | `IMPLEMENTATION_STATUS.md` |
| Workspace path confinement / symlink escape | `tests/unit/fs-tools.test.ts`, executor tests | `IMPLEMENTATION_STATUS.md` |
| Prompt-injection/tool isolation (no builtin tools, active tool list, no submit for specialists) | Pi SDK mock-model tests, mock e2e | `IMPLEMENTATION_STATUS.md` |
| Submission gate dedup/evidence/no-oracle | `tests/integration/submission.test.ts`, mock contract tests | `IMPLEMENTATION_STATUS.md` |
| Benchmark URL/token containment | `tests/mock/benchmark-client.test.ts`, `tests/unit/benchmark-normalize.test.ts` | `IMPLEMENTATION_STATUS.md` |
| Storage quota/GC | `tests/unit/artifacts.test.ts` (+ integration tests) | `IMPLEMENTATION_STATUS.md` |
| Image hygiene/size/history/export scan | `scripts/image-check.sh` on local build | `IMPLEMENTATION_STATUS.md` (`DOCKER_BUILD_PASS`) |
| Repo/history secret scan | `scripts/secret-scan.sh --include-history`, CI `secret-scan` job | CI runs / `IMPLEMENTATION_STATUS.md` |
| Supply-chain pinning | `package.json`/`package-lock.json`, `Cargo.toml`/`Cargo.lock`, workflow SHA pins | repo files + review |
