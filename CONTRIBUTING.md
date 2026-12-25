# Contributing to Arona

Thanks for considering a contribution. Arona is an autonomous penetration-testing agent for
Tsecbench v2 built on the Pi Coding Agent SDK. Please read this short guide and the design
documents before opening a pull request.

## Scope

What is in scope:

- Control plane (`src/`): config/validation, redaction/secret hygiene, benchmark client
  normalization and scheduler, budgets, submission gate, storage/artifacts, evidence service,
  workspace-confined file tools, Pi SDK session/commander/specialist orchestration, CLI.
- Rust executor `crates/arona-exec`: privilege drop, env allowlist, rlimits, process-group
  timeout, output caps, structured JSON protocol (`docs/CONTRACTS.md` §5).
- Container image (`deploy/`): multi-stage build, six-domain P0 tool set, hygiene, size budget
  (<= 3,221,225,472 bytes).
- Generic skills (`skills/`), generic documentation (`docs/`), tests (`tests/`), scripts
  (`scripts/`), CI/release workflows (`.github/workflows/`).
- Generic protocol compatibility for Tsecbench v2 (list/start/submit/close) and generic
  capability workflows.

Out of scope (please do not send PRs for these):

- Task-specific payloads, per-challenge/CVE hardcoded steps, challenge-ID/domain special cases,
  answer corpora, or history-derived solver knowledge.
- Real benchmark data, copied challenge attachments, historical flags, prior session logs, or
  anything derived from private historical task archives.
- Reimplementing nmap/nuclei/sqlmap/pwntools/Pi; web dashboards; cross-run historical attack
  knowledge bases; accessing unassigned internet targets.
- Large GUI/decompiler suites (Ghidra etc.) or packages that break the 3 GiB image budget.

## Secrets and no historical data rules

These are hard rules; PRs violating them are rejected and may require history cleanup.

1. **No real secrets anywhere.** Never commit `BENCHMARK_TOKEN`, `LLM_API_KEY`, API keys,
   passwords, private keys, cookies, tokens, real endpoints with query strings, or personal
   config files. Use placeholders only: `replace-with-*`, `placeholder`, `<...>`, and
   `https://*.example.invalid` URLs.
2. **Runtime env only.** Credentials are injected at runtime; code reads them from the
   environment through the config layer (`SecretString`). Tests use synthetic placeholders or
   local mock servers and never read `~/.pi`, `~/.claude`, `~/.aws`, `~/.ssh`, or host env
   credentials.
3. **No secret echo.** Logs, CLI/doctor output, error messages, tool results, session files, and
   SQLite must pass through the redactor. If you add a log field or tool result, add a negative
   test proving registered secret values and secret-named keys are absent.
4. **No historical data / answer memory.** Do not copy or read prior benchmark/CTF artifacts,
   old tokens, old sessions, task-number/flag/answer mappings, or personal download directories
   into the repository, tests, prompts, skills, or fixtures. Fixture labs under
   `tests/fixtures/labs/` must be self-written, deterministic, and use obvious fake flags.
5. **No benchmark-specific content.** Challenge IDs, domains, flag formats, or solutions must
   not appear as special cases in code or prompts. Protocol compatibility and generic domain
   methods only.
6. **Image/build hygiene.** Keep `.env*` (except `.env.example`), keys, state, sessions, logs,
   `node_modules`, `dist`, `target`, `.workpile`, `.scratch`, and `release/` out of git and build
   context. Do not bake secrets into image layers or use BuildKit secret mounts with real keys.
7. If you discover an accidental exposure, follow `docs/SECURITY.md` §10 (rotate, remove,
   rescan, record without the value).

Run before every PR:

```bash
bash scripts/secret-scan.sh --include-history
```

It prints locations and rule names only; any hit fails the scan.

## Development setup

- Node >= 22.19.0 (tested 22.22.1); npm 9.2 requires `--legacy-peer-deps`.
- Rust toolchain (`cargo`, `rustc`, `clippy`) for the executor crate.
- Docker for image work.

```bash
npm ci --legacy-peer-deps
npm run typecheck
npm run test:unit
npm run test:mock
bash scripts/test.sh            # includes cargo test/clippy when the crate exists
bash scripts/build.sh           # tsc + cargo release -> dist/bin/arona-exec
npm run mock-e2e                # deterministic mock model/benchmark/lab end-to-end
```

## Test requirements

Every PR must keep the suite green and add tests for what it changes:

- Bug fixes and new behavior: add or extend tests in the right suite (`tests/unit/`,
  `tests/mock/`, `tests/integration/`, or Rust `#[cfg(test)]` in `crates/arona-exec`).
- Error paths, timeouts, and secret handling: add explicit negative tests (secret absent from
  serialized output, path escape rejected, timed-out process group has no survivors, non-zero
  exit/timeout never reported as success).
- New model-visible tool: update TypeBox schema, structured result, permission checks,
  redaction, active-tools list assertions, mock e2e, and docs (`docs/CONTRACTS.md` §8).
- New/changed config env var: update `.env.example` (placeholder only), `src/config.ts`,
  tests, README configuration table, and `docs/CONTRACTS.md` if semantics change.
- Rust: `cargo test --locked` and `cargo clippy --locked -- -D warnings`; keep `Cargo.lock`
  updated when dependencies change; pin exact versions.
- Tests must be deterministic and offline: bind mock servers to `127.0.0.1:0`, use temp state
  dirs, clean up in `finally`, no real network, no wall-clock/random assertions, no personal
  config reads. See `docs/TESTING.md` §4.
- Do not weaken existing assertions to make code pass; if a frozen contract must change, update
  `docs/CONTRACTS.md` and the contract tests with maintainer review first.
- Do not claim a higher evidence level than what you ran. Mock tests are `LOCAL_MOCK_PASS`;
  only record `LIVE_MODEL_PASS`, `DOCKER_BUILD_PASS`, `PLATFORM_E2E_PASS` in
  `docs/IMPLEMENTATION_STATUS.md` with the exact command and result.

## PR checklist

- [ ] Change is within scope (no task-specific/historical content, no real secrets/endpoints).
- [ ] `npm run typecheck` passes.
- [ ] `npm run test:unit` and `npm run test:mock` pass (or `bash scripts/test.sh`).
- [ ] Rust `cargo test --locked` + `cargo clippy --locked -- -D warnings` pass when the crate
      is touched; `Cargo.lock` updated and committed if dependencies changed.
- [ ] New behavior/error/timeout/secret paths have tests; negative assertions included.
- [ ] `bash scripts/secret-scan.sh --include-history` passes (0 findings).
- [ ] Docs updated when behavior, env vars, tools, or commands change (`README.md`, `docs/*`,
      `CHANGELOG.md` under `[Unreleased]`).
- [ ] Image changes: `scripts/image-check.sh` passes on a local build (size <= 3,221,225,472
      bytes, history/export secret scan, hygiene, required binaries); record size/digest in the
      PR description if relevant.
- [ ] No generated artifacts, logs, state, `dist/`, `node_modules/`, `.env`, `.workpile/`, or
      `release/` staged.
- [ ] `docs/IMPLEMENTATION_STATUS.md` updated only with real, executed evidence; unverified
      items stay TODO/BLOCKED.
- [ ] Commit message explains what and why; PR description lists commands run and results
      (without secrets).

## Reporting issues and vulnerabilities

- Bugs/feature requests: open a regular issue with reproduction steps, using placeholder env
  values.
- Security issues: follow `docs/SECURITY.md` §10; do not open a public issue with exploit
  details or secret values.
- Live platform/credential issues (missing `BENCHMARK_*`, revoked `LLM_API_KEY`) are recorded
  as blockers in `docs/IMPLEMENTATION_STATUS.md`, not worked around with personal credentials.

## License

By contributing, you agree that your contributions are licensed under the MIT License (see
`LICENSE`).
