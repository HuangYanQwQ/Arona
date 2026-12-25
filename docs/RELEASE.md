# Arona Release Guide

> Companion to [`ARCHITECTURE.md`](ARCHITECTURE.md), [`TESTING.md`](TESTING.md),
> [`SECURITY.md`](SECURITY.md), and the authoritative gates in
> [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md). This document describes how Arona
> versions, builds, and publishes releases. Nothing here claims a release has already been
> pushed or that any gate is currently green; check `IMPLEMENTATION_STATUS.md` first.

## 1. Versioning

- Arona uses [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`
  (`-prerelease` allowed, e.g. `0.2.0-rc.1`).
- While `0.x`, minor increments may include breaking interface changes (the frozen contracts in
  [`CONTRACTS.md`](CONTRACTS.md) are the compatibility reference); document breaking changes
  clearly in `CHANGELOG.md`.
- The version has one source of truth in `package.json` `"version"`; keep `ARONA_VERSION` in
  `src/types.ts` (used by CLI `version`/`User-Agent: Arona/<version>`) and `CHANGELOG.md` in
  sync.
- Git tags are annotated and named `vMAJOR.MINOR.PATCH` (e.g. `v0.1.0`), pointing at the
  commit that was built and tested. Never move or force-push a published tag.
- Pre-releases use `vX.Y.Z-rc.N`; the release workflow accepts any `v*` tag but notes/pre-release
  flags should be set manually for `-rc`/`-beta` tags.

## 2. Local release artifacts

`scripts/release.sh` prepares artifacts in `release/<version>/` (ignored by git via
`.gitignore`: `release/`).

### 2.1 Artifact plan

| Artifact | Description |
|---|---|
| `arona-exec-linux-<arch>` | Rust `arona-exec` release binary (`amd64`/`arm64` from `uname -m`), mode 0755, built with `cargo build --release --locked`. |
| `arona-source-<version>.tar.gz` | Source archive: `git archive HEAD` when in a git repo (prefix `arona-<version>/`); otherwise a filtered tar excluding `node_modules`, `dist`, `release`, `.git`, `.workpile`, `.tmp`, `.scratch`, coverage, target dirs, env/key/db/log files. |
| `RELEASE_INFO.txt` | Metadata: name, version, tag, commit, arch, node version, UTC timestamp, sizes of binary and archive, pointer to status/evidence docs. Contains no secrets or env values. |
| `SHA256SUMS` | `sha256sum -c`-compatible checksums for the binary, source archive, and `RELEASE_INFO.txt` (relative file names). |

The runtime Docker **image** is published separately (or recorded by digest and size in the
release notes/status): record `docker image inspect -f '{{.Size}}'` (must be <= 3,221,225,472
bytes) and the image digest (`docker image inspect -f '{{.Id}}'` or registry digest). The
current workflow publishes a release-notes/digest record rather than pushing an image to a
registry; pushing to a registry requires explicit operator credentials and is out of scope for
the tag workflow.

### 2.2 Commands

```bash
# Dry-run (default): prints the plan; writes nothing, creates no tag, makes no network calls.
bash scripts/release.sh
bash scripts/release.sh --version 0.1.0

# Prepare artifacts + annotated local tag (runs build + tests first by default)
bash scripts/release.sh --prepare --tag
bash scripts/release.sh --prepare --tag --skip-tests      # only if tests already ran on this exact commit
bash scripts/release.sh --prepare --tag --skip-build      # reuse existing dist/ + dist/bin/arona-exec

# Local-only replacement of an existing tag (never combine with --push)
bash scripts/release.sh --prepare --tag --force-tag

# Verify artifacts
(cd release/0.1.0 && sha256sum -c SHA256SUMS)

# Publish to GitHub (requires GH_TOKEN in env; see §3)
GH_TOKEN="$(<your-local-token-file)" bash scripts/release.sh --prepare --push
```

Notes and guards:

- Dry-run is the default; `--prepare` is required to write files. `--tag` requires `--prepare`.
- The script refuses a dirty working tree unless `--allow-dirty` (for scratch builds); release
  candidates must be built from a committed, clean tree.
- `--version` defaults to `package.json` version and must match it unless `--allow-mismatch`.
- `--prepare` requires `dist/index.js` and `dist/bin/arona-exec` (run `scripts/build.sh` first;
  the script calls it unless `--skip-build`).
- Never pass tokens as command-line arguments (they appear in `ps`/shell history). `release.sh`
  reads only `GH_TOKEN` (or `GITHUB_TOKEN`) from the environment and reports only SET/MISSING.

## 3. GitHub Release process

### 3.1 Automated (workflow)

`.github/workflows/release.yml` runs on pushed `v*` tags:

1. Checks out the tag with full history; verifies the tag starts with `v` and resolves version.
2. Sets up pinned Node 22.22.1 and Rust 1.100.1 (actions pinned by commit SHA).
3. `npm ci --legacy-peer-deps`, `tsc --noEmit`, `npm run build`, `vitest run` (mock-only env),
   `scripts/secret-scan.sh --include-history`.
4. Cargo test, clippy `-D warnings`, and release build (`--locked`); requires
   `crates/arona-exec/Cargo.toml` and a committed `Cargo.lock`; copies `dist/bin/arona-exec`.
5. `scripts/release.sh --prepare --skip-build --skip-tests --version <ver>` creates the assets.
6. `softprops/action-gh-release` (pinned SHA) creates the GitHub Release for the tag with
   `generate_release_notes: true`, uploading `arona-exec-linux-amd64`,
   `arona-source-<version>.tar.gz`, `SHA256SUMS`, `RELEASE_INFO.txt`.

Permissions: workflow default `contents: read`; only the `release` job has `contents: write`.
No repository secrets are needed or echoed; GitHub provides `GITHUB_TOKEN` to the release action.

### 3.2 Manual via `gh` or API

If you prefer to publish from a prepared local tree:

```bash
# Preconditions: clean committed tree, tag exists locally, GH_TOKEN set in env (never on argv).
export GH_TOKEN="$(<your-local-token-file)"          # placeholder for your own secure source
bash scripts/release.sh --prepare --tag --skip-build --skip-tests
git push origin v0.1.0
gh release create v0.1.0 \
  --title "Arona v0.1.0" \
  --notes-file <notes.md> \
  release/0.1.0/arona-exec-linux-amd64 \
  release/0.1.0/arona-source-0.1.0.tar.gz \
  release/0.1.0/SHA256SUMS \
  release/0.1.0/RELEASE_INFO.txt
# or API:

# gh api repos/<owner>/<repo>/releases -f tag_name=v0.1.0 -f name="Arona v0.1.0" -F draft=true  (then upload assets)
```

`scripts/release.sh --push` wraps the `gh release create` path; it checks `GH_TOKEN` presence
and exits with code 3 + manual instructions when missing. Use `--notes-file` to supply release
notes; otherwise a minimal generated note is used (no benchmark results are claimed).

### 3.3 "Not pushed" checklist when push is blocked/unavailable

If credentials, network, or a remote are unavailable, do not fake a release. Report:

- [ ] `git log -1 --oneline` (commit hash) and `git tag -l 'v*'` (local tags only).
- [ ] `git status --short` is clean (no untracked release/workpile/stage leftovers).
- [ ] Remote URL configured (`git remote -v`), but **not pushed** — state this explicitly.
- [ ] `bash scripts/secret-scan.sh --include-history` -> PASS (0 findings).
- [ ] `bash scripts/test.sh --skip-rust`/full -> PASS, with the summary table.
- [ ] `release/<version>/` contains the four assets; `sha256sum -c SHA256SUMS` OK.
- [ ] `docker image inspect` size + digest recorded (or `DOCKER_BUILD_PASS` is BLOCKED).
- [ ] `GH_TOKEN` status is `MISSING` or network blocked — manual commands to finish later are
      included (without any token value).
- [ ] `docs/IMPLEMENTATION_STATUS.md` states the release is NOT pushed and lists the local tag
      and artifact paths.

After pushing, verify: `git ls-remote origin refs/tags/v<version>`, `gh release view v<version>`
asset list, and download + `sha256sum -c` the published `SHA256SUMS`.

## 4. Release checklist (must reference IMPLEMENTATION_STATUS gates)

Before tagging or publishing, confirm each item against [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md).
A release is blocked if any required gate is TODO/BLOCKED/FAIL unless the release is explicitly
marked as an unreleased development snapshot (and it must still pass tests and secret scan).

| # | Gate | Required evidence | Status source |
|---|---|---|---|
| R1 | Git history is clean | `.workpile/`, `dist/`, `node_modules`, scratch, stale stage content are not tracked; `git rev-list --objects --all` shows no worker sandbox/temp files; see [`LEAD_REVIEW_NOTES.md`](LEAD_REVIEW_NOTES.md) | repo + lead sign-off |
| R2 | Secret/forbidden-content scan | `bash scripts/secret-scan.sh --include-history` PASS (0 findings); `.env.example` placeholder-only; no personal email/real endpoints in tracked docs/code | CI `secret-scan` / local capture |
| R3 | TypeScript checks | `tsc --noEmit` and `vitest run` PASS on the tagged commit | CI `typescript` job |
| R4 | Rust checks | `cargo test --locked`, `cargo clippy -- -D warnings`, `cargo build --release --locked` PASS; `Cargo.lock` committed | CI `rust` job |
| R5 | Mock end-to-end | `npm run mock-e2e` PASS (`LOCAL_MOCK_PASS`), active tools match allowlist | local/CI evidence |
| R6 | Live model smoke | `LIVE_MODEL_PASS` recorded in `IMPLEMENTATION_STATUS.md` with valid runtime `LLM_API_*` (or explicitly N/A with reason) | status ledger §§ |
| R7 | Docker build + gate | `DOCKER_BUILD_PASS`: `image-check.sh` PASS (size <= 3,221,225,472 bytes, history + export secret scan, hygiene, required binaries); digest/size recorded | status ledger / CI `docker` job |
| R8 | Live Tsecbench v2 | `PLATFORM_E2E_PASS` recorded (or release notes must state that live benchmark verification is not yet done; never claim it) | status ledger |
| R9 | Contracts/doc parity | `README.md`, `.env.example`, `docs/*` match actual env names/flags/version; `CHANGELOG.md` has the version entry | PR review |
| R10 | Version consistency | `package.json` version == tag == `ARONA_VERSION` == `CHANGELOG.md` heading | `release.sh` guard + review |
| R11 | Artifacts & checksums | `release/<version>/` assets exist; `sha256sum -c SHA256SUMS` OK; `RELEASE_INFO.txt` commit matches tag commit | local verify |
| R12 | Release notes safety | Notes/assets contain no tokens, real endpoints, flags, flags candidate, or challenge-specific solutions; only placeholders (`*.example.invalid`) | review |

## 5. Reproducibility notes

- **Node dependencies:** `package-lock.json` (lockfileVersion 3) with resolved URLs and integrity
  hashes is committed; always install with `npm ci --legacy-peer-deps` (npm 9.2 peer-resolution
  bug requires the flag). `package.json` pins exact versions for direct deps; no `^`/`~`.
- **Rust dependencies:** exact `=x.y.z` pins in `Cargo.toml` and a committed `Cargo.lock`;
  build/test/clippy use `--locked` and fail if the lockfile would change. Do not commit
  `target/`.
- **Toolchains:** CI pins Node `22.22.1` and Rust `1.100.1` (see `env:` in
  `.github/workflows/ci.yml` and `release.yml`). Record actual local versions in
  `RELEASE_INFO.txt`.
- **GitHub Actions:** every third-party action is pinned by full commit SHA with the version in
  a comment (`actions/checkout` v4.2.2, `actions/setup-node` v4.4.0,
  `actions-rust-lang/setup-rust-toolchain` v1.9.0, `softprops/action-gh-release` v2.6.2).
  Update SHAs deliberately and review diffs.
- **Source archive:** built by `git archive HEAD` from the tagged commit; archive contents are
  deterministic for the commit (git mtime preserved). `RELEASE_INFO.txt` includes a build
  timestamp, so the tarball of `release/` itself is not byte-reproducible, but all code and
  checksums are tied to the commit.
- **Container image:** base images pinned by tag (digest pinning recommended when available);
  apt/pip/go packages pinned to explicit versions and recorded by `doctor --tools`; multi-stage
  build with no network at runtime. Image digest and size are the canonical identity; do not
  claim byte-identical rebuilds unless the Dockerfile pins digests and disables timestamps.
- **Verification commands:** anyone can verify a published release by checking out the tag,
  running `npm ci --legacy-peer-deps && bash scripts/test.sh`, and comparing downloaded asset
  hashes against `SHA256SUMS`.

## 6. Changelog and release notes

- Add entries under `## [Unreleased]` in [`CHANGELOG.md`](../CHANGELOG.md) as changes land; at
  release time, rename to `## [<version>] - <date>` and start a fresh `Unreleased` section.
- Keep a Changelog style sections: Added, Changed, Deprecated, Removed, Fixed, Security.
- Release notes must be evidence-honest: describe what was tested and at which evidence level
  (with a link to `docs/IMPLEMENTATION_STATUS.md`). Do not write "Tsecbench v2 passed" or
  "beats benchmark" unless the status ledger records `PLATFORM_E2E_PASS` with attached evidence.

## 7. Post-release rollback / hotfix

- Do not delete or rewrite a published tag; publish a new patch release with the fix.
- If a secret was exposed in an artifact or history: revoke/rotate it first, remove the asset or
  release, follow `docs/SECURITY.md` §10, and note the incident in the changelog without the
  secret.
- If the image exceeds the size gate or fails hygiene: fix the Dockerfile/tool set and rebuild;
  never publish an over-size image with a waiver note — the 3 GiB gate is hard.
