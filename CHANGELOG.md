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
