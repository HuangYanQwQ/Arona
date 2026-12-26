# Changelog

All notable changes to Arona are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the project is in
the `0.x` series, minor releases may include breaking changes to internal contracts; see
`docs/CONTRACTS.md`.

## [Unreleased]

### Added

- Project scaffolding: TypeScript / Node.js 22 control plane with Pi Coding Agent 1.11.0 SDK
  pinned (`@earendil-works/pi-coding-agent@1.11.0`), strict `tsconfig`, vitest configuration,
  and locked dependencies (`package.json`, `package-lock.json`).
- Configuration contract (`src/config.ts`): strict environment-only loading for benchmark and
  model endpoints, validation with stable reason codes, `SecretString` wrapping for tokens/keys,
  and `doctor` presence checks that never echo values.
- Secret hygiene primitives (`src/state/redact.ts`, `src/logger.ts`): `SecretString` redaction,
  central `Redactor` with structural secret patterns, and structured JSON logging.
- SQLite state layer and budget accounting (`src/state/db.ts`, `src/controller/budgets.ts`).
- Benchmark API adapter (`src/benchmark/*`) and scheduler/controller (`src/controller/*`) with
  conservative response normalization, error taxonomy, retry/backoff, submission gate, and run
  report.
- Tool layer (`src/tools/*`, `src/state/artifacts.ts`) including the `arona-exec` wrapper,
  workspace-confined file tools, evidence service, and storage quota/GC manager; CLI entry point
  (`src/index.ts`) with `run`, `doctor`, `version`, and `mock-e2e`.
- Mock test infrastructure (`tests/mock/*`, `tests/integration/*`, `tests/unit/*`) and
  deterministic mock end-to-end scenario.
- Generic six-domain skills and P0 tool reference (`skills/*`, `docs/TOOLS.md`).
- Documentation baseline: `README.md`, `docs/ARCHITECTURE.md`, `docs/CONTRACTS.md`,
  `docs/TESTING.md`, `docs/SECURITY.md`, `docs/RELEASE.md`, `docs/IMPLEMENTATION_STATUS.md`,
  `CONTRIBUTING.md`, `CHANGELOG.md`, `LICENSE` (MIT), `.env.example` (placeholders only).
- Scripts: `scripts/build.sh`, `scripts/test.sh`, `scripts/release.sh`,
  `scripts/secret-scan.sh` (with allowlist), `scripts/image-check.sh`, `scripts/check-set.sh`.
- CI and release workflows: `.github/workflows/ci.yml` (TypeScript, Rust, Docker gate, secret
  scan) and `.github/workflows/release.yml` (tag-driven release with `SHA256SUMS`), with
  third-party actions pinned by commit SHA.

### Pending / not yet verified

This section lists work that is planned or in progress; it is **not** a claim of completion.
Authoritative status and evidence live in `docs/IMPLEMENTATION_STATUS.md`.

- Rust `arona-exec` crate (privilege-drop executor: UID/GID drop, env allowlist, rlimits,
  process-group timeout, output caps) and its tests.
- Container image (`deploy/Dockerfile`, `deploy/docker-entrypoint.sh`) with the six-domain P0
  tool set; size gate and image hygiene checks (`DOCKER_BUILD_PASS`).
- Live model smoke (`LIVE_MODEL_PASS`) and live Tsecbench v2 verification (`PLATFORM_E2E_PASS`);
  no live benchmark run has been recorded yet.
- Pushing the repository and publishing GitHub Releases.

## [v1.1 — Tsecbench v1 improvement round, unreleased]

Post-v1-eval improvements driven by `docs/HANDOVER_TSECBENCH_V1.md` and
`docs/IMPROVEMENT_PLAN.md` (87% run 78446 backlog). Generic mechanisms only; no task-specific
material. Detailed evidence is recorded in `docs/IMPLEMENTATION_STATUS.md §10`.

### Added

- **Model-layer transient error recovery (P0-1 / c-03)**: `src/agent/model-errors.ts` classifies
  provider errors (403 HTML gateway pages, 5xx, 429, stream/connection resets = recoverable;
  auth/quota/policy/request errors = permanent). The commander driver loop in
  `src/agent/commander.ts` detects `stopReason:"error"` assistant turns and thrown prompt errors,
  resumes the same session with a generic `MODEL_RECOVERY_PROMPT` after bounded exponential
  backoff, preserves accepted flags/evidence, and reports `MODEL_ERROR_UNRECOVERED` /
  `MODEL_ERROR_UNRECOVERABLE` when it cannot continue. Config: `ARONA_MODEL_RECOVERY_MAX_ATTEMPTS`
  (default 8), `ARONA_MODEL_RECOVERY_BASE_MS` (2000), `ARONA_MODEL_RECOVERY_MAX_DELAY_MS` (60000).
- **Multi-flag completion semantics and continuation (P0-2 / b-01, b-02, b-03)**:
  - `CommanderOutcome.status` gains `"partial"`; `SchedulerState` gains `"PARTIAL"`; a natural end
    or `task_finish(completed)` with a known unmet `flags_total` becomes `partial`
    (`INCOMPLETE_FLAGS`) and stays in the scheduler retry pool (defense in depth in runner and
    scheduler).
  - `arona_task_finish` validates `completed` against `flags_total`, accepts `partial`, and returns
    `INCOMPLETE_FLAGS` with accepted/total/remaining while flags remain.
  - `arona_task_status` reports `flags_accepted_total`, `flags_total`, `flags_remaining`,
    `challenge.flags_remaining`; `is_completed` no longer misreports true for partial flags.
  - `arona_submit_flag` returns `attempts_remaining`/`attempts_limit`; the default submission
    budget scales as `max(16, flags_total * 4)` for multi-flag tasks (explicit config remains a
    hard cap).
  - `buildTaskPrompt` renders `Flags already accepted` / `Flags remaining`, a generic multi-flag
    discipline section, and (on retry rounds) a `<<<PREVIOUS_HANDOFF` untrusted block with
    resume instructions (`artifacts/plan.md`, `arona_task_status`, `arona_list_evidence`).
  - Stable per-challenge workspace/log layout (`src/state/layout.ts`:
    `work/challenges/<challengeId>/`, `logs/challenges/<challengeId>/`, root-only
    `.arona-supervisor/handoff.json`) survives across rounds/new processes; handoff is persisted
    in `sessions.handoff_json` and the workspace.
  - Generic multi-flag guidance added to `skills/task-triage-and-hypothesis-tracking` and
    `skills/evidence-and-submission-discipline`.
- **Budget / orchestration (P1-1)**: `solve --gap` is wired to `SchedulerOptions.roundGapMs`;
  `computeSessionLimits` calibrates soft turn/token limits (e.g. 1800s -> 180 turns; shared by
  `budgets.ts` and the commander); new `scripts/v1_orch_schedule.py` pure-stdlib policy module
  (partial priority + weighted minutes, stall down-weighting, write-off after consecutive
  zero-progress rounds, history tracking) wired into `scripts/v1_eval_orchestrator.py` with
  multi-pass runs (`--passes`, `--partial-weight`, `--stall-weight`, `--stall-after`,
  `--writeoff-after`, `--revisit-written-off`, `--max-minutes`) and report history merge.
- **Generic capability skills (P1-2)**: `skills/binary-analysis-and-exploitation` adds a firmware
  unpacking pipeline (§1.1) and constraint-solving / Unicorn emulation / z3 / oracle-loop workflow
  for authorization and key-check binaries (§9) using the image's `python3-z3`, `unicorn`,
  `capstone`; `skills/web-recon-and-vuln-scanning` adds modern JS framework, RSC/App Router,
  Server Actions (`Next-Action`), route handler and source-map probing (§2.1).
- **Configurable delegate caps (P1-2)**: `ARONA_DELEGATE_DEADLINE_CAP_SECONDS` (default 480),
  `ARONA_DELEGATE_MAX_TURNS` (default 60), `ARONA_DELEGATE_MAX_TOKENS` (default 1000000);
  safety boundaries unchanged.
- **Optional in-run compaction (P2-1)**: `ARONA_PI_COMPACTION_ENABLED` (default off) with
  `ARONA_PI_COMPACTION_RESERVE_TOKENS` / `ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS`.
- **Tests**: `tests/mock/model-recovery.test.ts`, `tests/mock/multi-flag.test.ts`,
  `tests/scripts/v1_orch_schedule.test.ts`, `tests/scripts/v1_orch_driver.test.ts`,
  `tests/unit/config-limits.test.ts`, plus extended `prompts.test.ts`, `tools.test.ts`,
  `budgets.test.ts`, `session-factory.test.ts`, `repo-skills.test.ts`.
- **Docs**: `docs/IMPROVEMENT_PLAN.md`, updated `docs/CONTRACTS.md` (§3.4, §4.2, §6, new §8),
  `docs/ARCHITECTURE.md` (§8), `README.md` env table, `.env.example`.

### Changed

- `tests/helpers/test-env.ts` / `tests/unit/_helpers.ts` follow the stable workspace layout.
- `arona_submit_flag` receipt `data` now includes `attempts_remaining`/`attempts_limit` (additive).
- `v1_eval_orchestrator.py` default is now multi-pass (`--passes 3`) with policy-driven budgets.

### Fixed

- `arona_task_status.is_completed` could report true for partial flags after a stale local
  `COMPLETED` row; now requires platform completion or a satisfied known total.
- `arona_task_finish(completed)` could end a multi-flag challenge early via a fake/partial path;
  the supervisor-side validation and commander defensive downgrade prevent it.
- Model gateway 403 HTML errors no longer abandon remaining budget in the commander.
