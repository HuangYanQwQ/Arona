---
name: web-recon-and-vuln-scanning
description: Structured web reconnaissance and vulnerability discovery against an assigned HTTP target (baseline capture, fingerprinting, content discovery, parameter fuzzing, template scans, manual confirmation). Use when task metadata exposes a URL, web service, or HTTP port.
---

# Web recon and vulnerability scanning

## Scope and preconditions

- Work only against targets assigned by the current task (metadata, container address, or explicit target list). Never scan unrelated hosts, public internet targets, or other tasks' addresses.
- Identify the base URL(s) from task metadata: `<scheme>://<host>:<port>`. If only a `host:port` is given, probe both `http` and `https` with a short timeout before scanning.
- All commands run through `arona_bash`. Treat its result fields as the source of truth: `ok`, `exit_code`, `timed_out`, `truncated`, `stored_output_path`, `artifacts`, `evidence_ids`, `summary`, `error`.
- Workspace convention: write durable scan output to `artifacts/` (workspace-relative), throwaway input/wordlists to `scratch/`. Use relative paths in commands (the working directory is the task workspace).
- Keep scans bounded: small thread counts, short per-request timeouts, and explicit time budgets. Long or interactive jobs belong in tmux (see skill `interactive-shells-and-background-jobs`).

## 0. Tool availability self-check

Run a quick check before relying on optional tools:

```bash
for t in curl jq ffuf gobuster nuclei sqlmap nikto whatweb wafw00f; do
  command -v "$t" >/dev/null 2>&1 && echo "have $t" || echo "missing $t"
done
```

- Prefer `curl` + `jq` as the universal fallback. If a tool is missing, adapt the workflow instead of assuming it exists.
- Do not hard-code version numbers. Versions come from the image's `arona doctor --tools` output or from `<tool> --version` run at runtime.
- Record missing tools as you go; report them so the commander knows which capability paths are unavailable.

## 1. Baseline HTTP capture

Capture the root response before any noisy probing so later diffs have a reference.

```bash
curl -sS --max-time 20 -D artifacts/<host>_root.headers -o artifacts/<host>_root.body \
  -w 'code=%{http_code} size=%{size_download} time=%{time_total}\n' <target>/
curl -sS --max-time 20 -X OPTIONS -D artifacts/<host>_options.headers -o /dev/null -w 'options=%{http_code}\n' <target>/
```

- Follow redirects only after inspecting `Location`; re-capture the final URL separately.
- Record: scheme, host:port, `Server`/`X-Powered-By` headers, cookies and flags, auth requirements (401/403/redirect to login), TLS certificate hints, and error-page signatures.
- Establish a soft-404 baseline with a random non-existent path:

```bash
curl -sS -o artifacts/<host>_404.body -w '404code=%{http_code} 404size=%{size_download}\n' \
  --max-time 20 '<target>/<random-nonexistent-token>'
```

- Hash or diff baseline bodies (`sha256sum`, `cmp`) so later discovery can filter identical soft-404 responses.

## 2. Technology and WAF fingerprinting

- Run `whatweb -a 1 --color=never <target>/` and `wafw00f <target>/` when available; capture output to `artifacts/`.
- Manually inspect headers, HTML comments, generator meta tags, cookie names, static asset paths, and JS bundles for framework, server, and version clues.
- Treat every fingerprint as a *hypothesis*: confirm by observing behavior (routing rules, extension handling, error format, default paths).
- A WAF/CDN signal changes throttling, encoding, and header handling. Switch to the `evasion-and-payload-encoding` skill rather than increasing request rate.

## 3. Content and directory discovery

Use a generic, bundled wordlist (`<wordlist>`), never a task-specific or historical list. Keep request rates low; stop early if the target degrades.

```bash
gobuster dir -u <target> -w <wordlist> -t 15 --timeout 10s -s '200,204,301,302,307,401,403' \
  -o artifacts/gobuster_<host>.txt
```

```bash
ffuf -u <target>/FUZZ -w <wordlist> -t 20 -timeout 10 -mc 200,204,301,302,307,401,403 \
  -ac -of json -o artifacts/ffuf_<host>.json
```

- Calibrate with `-ac` or an explicit `-fs <baseline-size>` filter so a wildcard/soft-404 route does not produce thousands of false positives.
- Add extensions (`-e .js,.json,.txt,.bak`) only when the technology fingerprint justifies them.
- High-value generic targets: `robots.txt`, `sitemap.xml`, `.git/HEAD`, `.env` (report presence, do not exfiltrate secrets into logs), backup/archive extensions, API docs (`/openapi.json`, `/swagger.json`, `/api/docs`), GraphQL endpoints, `/actuator`, `/server-status`, admin/login routes.
- Every hit must be re-verified individually with `curl`; ffuf status codes alone are not a finding.
- For virtual hosts (when an IP with a Host requirement is given), compare a fixed path across candidate `Host:` headers with a bounded loop, and capture the differing response.

## 4. Endpoint and parameter discovery

- Extract routes and parameters from HTML forms, inline scripts, and referenced JS files. Save extracted URLs and parameter names to `artifacts/` rather than only printing them.
- Probe parameter names with a small generic candidate set against a known endpoint, comparing status, length, word count, and timing to the unparameterized baseline.
- For GET parameters use `curl -G --data-urlencode '<param>=<probe>'` so values are encoded predictably.
- For JSON APIs, capture a valid baseline request (method, headers, body) first, then mutate one field at a time. Note required headers such as `Content-Type` and `Accept`.

## 5. Template-based scanning with nuclei

- Use only the public generic templates shipped in the image (`nuclei`'s installed templates directory) — never task-specific templates and never templates downloaded ad hoc from arbitrary URLs.
- Scope templates using the fingerprint (for example server/framework tags) instead of blasting the whole template set at maximum concurrency.

```bash
nuclei -u <target> -severity low,medium,high,critical -jsonl -o artifacts/nuclei_<host>.jsonl \
  -rl 20 -timeout 10 -stats -silent
```

- If the installed templates directory is elsewhere, discover it with `nuclei -tl` or the documented flags; record the path you used in notes.
- Keep request rate and concurrency conservative (`-rl`, `-c`). A template hit is a *lead*, not confirmed evidence, until reproduced manually.
- If nuclei is unusable (missing templates, WAF blocking), record why and fall back to manual `curl` checks.

## 6. Manual confirmation of candidate findings

Reproduce every candidate with the smallest possible request and capture request + response:

```bash
curl -sS --max-time 20 -D artifacts/<finding>_req.headers -o artifacts/<finding>_resp.body \
  -w 'code=%{http_code} size=%{size_download}\n' '<target>/<path>?<param>=<probe>'
```

- Compare the probe response with a control response (different innocuous value) side by side; save both bodies.
- Confirm SQL/NoSQL/template/command/XXE-style hypotheses with non-destructive proofs (markers, error reflection, boolean/time differentials with tight bounds), not by altering data or running destructive statements.
- For sqlmap, start low and verify output rather than dumping everything:

```bash
sqlmap -u '<target>/<path>?<param>=<value>' --batch --level 2 --risk 1 \
  --timeout 15 --retries 1 --output-dir artifacts/sqlmap_<host>
```

- Use `--risk 3` / broad dump options only when the task and evidence justify it; prefer targeted enumeration.
- `nikto -host <target> -o artifacts/nikto_<host>.json -Format json` is useful for header/misconfiguration leads; treat its output as leads to verify.
- Never accept a scanner's "vulnerable" label as evidence without your own reproducible request/response.

## 7. Evidence capture checklist

- For each confirmed finding, note the `arona_bash` call id that produced it and the workspace-relative artifact path.
- Register evidence with `arona_record_evidence`, referencing the real tool call id and/or existing artifact file; never paste fabricated output. A snippet is capped at 4 KiB — reference artifacts for full output.
- Start at `confidence: observed`; raise to `verified` after a clean manual reproduction.
- Keep a running notes file `artifacts/findings_<host>.md`: confirmed findings, hypotheses, negative results, endpoints, and next steps. Negative results prevent repeat work and help delegation.
- Write an evidence chain that a verifier can independently replay: command, artifact path, expected result, actual result.

## 8. Handoff summary format

Return a compact summary to the commander: services and technologies observed, interesting endpoints and parameters, candidate vulnerabilities with confidence and evidence ids, artifacts paths, and the single most promising next action. Flag anything blocked by a WAF, missing tool, or target instability.

## Failure modes and troubleshooting

- `timed_out: true` or connect failures: retry once with a single request; check the target is reachable; lower scan concurrency and per-request timeout.
- Soft-404 / catch-all routes: recalibrate baseline size/hash, use filtering, and test two random paths to confirm.
- TLS errors on lab targets: `curl -k` may be required for self-signed certificates; record that verification was disabled.
- WAF 403/406/429: stop aggressive requests; switch to hypothesis-driven evasion, back off, and respect `Retry-After` semantics.
- Output truncated by `arona_bash`: always redirect large tool output to an artifact file and query only the needed subset with `jq`/`grep`.
- Missing wordlists or templates: locate the image-provided paths first (`ls`, tool help); do not download task-specific lists from the internet.

## Anti-patterns

- Do not run full-template nuclei or dirbusting at high concurrency against an assigned target without calibration.
- Do not treat scanner labels, template hits, or error strings as confirmed vulnerabilities.
- Do not attack credentials, accounts, or hosts outside the task scope.
- Do not fabricate evidence text or register evidence without a real tool call id or existing file.
- Do not run long foreground scans that exceed the command timeout; use background/tmux patterns instead.
