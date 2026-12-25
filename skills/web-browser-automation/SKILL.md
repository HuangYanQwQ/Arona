---
name: web-browser-automation
description: Conditionally use a headless Chromium/browser-automation tool (if installed in the image) to open task-provided web pages, capture rendered HTML, navigate JS-heavy flows, and save screenshots as workspace artifacts. Check availability first; fall back to curl + HTML parsing when absent.
---

# Web browser automation (conditional)

## Availability first

Browser tooling is optional and may not exist in the image. Check before planning around it:

```bash
for t in chromium chromium-browser google-chrome chrome agent-browser playwright node; do
  command -v "$t" >/dev/null 2>&1 && echo "have $t: $(command -v "$t")"
done
ls -d /usr/lib/chromium* /opt/google/chrome* 2>/dev/null || true
node -e 'try{require.resolve("playwright");console.log("have playwright node lib")}catch(e){console.log("no playwright lib")}' 2>/dev/null || true
```

- If no browser is available, do NOT try to install one or download binaries from the network. Note "browser unavailable" and continue with `curl` + HTML/JS static analysis (`web-recon-and-vuln-scanning`).
- If only a CLI like `chromium --headless` or a helper like `agent-browser` exists, use its documented flags via `--help` output you actually captured, not guessed flags.
- Run headless in the sandbox user context: specify a writable user-data-dir inside `scratch/` (e.g. `--user-data-dir=scratch/chrome-profile`), `--no-sandbox` only if required for the sandboxed UID and only for task-provided URLs, `--disable-gpu`, and a bounded virtual time budget.

## When a browser adds value

- Pages rendered mostly by client-side JavaScript where raw HTML lacks content, API calls, tokens, or routing clues.
- Multi-step UI flows (forms, login screens, wizards) where state/Session cookies matter.
- Capturing visual evidence: screenshots of a panel/response that proves an observation.
- Inspecting network requests made by the page (via CDP/Playwright or a logging proxy) to find hidden API endpoints.
- Downloading files triggered by JavaScript.

For simple HTTP responses, prefer `curl` — it is faster, easier to artifact, and less brittle.

## Basic headless patterns

### CLI screenshot (when `chromium`-family binary exists)

```bash
chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --user-data-dir=scratch/chrome-profile --window-size=1280,900 \
  --virtual-time-budget=8000 \
  --screenshot=artifacts/<name>.png '<target-url>' 2> artifacts/chromium_<name>.err
```

- Printed HTML dump (quick check):

```bash
chromium --headless=new --no-sandbox --disable-gpu --user-data-dir=scratch/chrome-profile \
  --virtual-time-budget=5000 --dump-dom '<target-url>' > artifacts/<name>.dom.html 2> artifacts/chromium_<name>.err
```

- `--dump-dom` gives the post-JS DOM; compare with the raw `curl` body to see what JavaScript added.
- Headless screenshots may fail due to missing shared libraries/fonts (check the `.err` file). If so, report the failure and fall back to HTTP analysis.

### Scripted browser (if a Playwright/Puppeteer-style node library is installed)

```js
// scratch/shot.mjs -- run with: node scratch/shot.mjs <url> artifacts/<name>.png
import { chromium } from 'playwright';
const [url, out] = process.argv.slice(2);
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await ctx.newPage();
const requests = [];
page.on('request', r => requests.push(r.method() + ' ' + r.url()));
await page.goto(url, { waitUntil: 'networkidle', timeout: 15000 });
await page.screenshot({ path: out, fullPage: true });
console.log(JSON.stringify(requests, null, 2));
await browser.close();
```

- Write the script under `scratch/` and pass URLs/output paths as arguments. Keep timeouts bounded (`page.setDefaultTimeout(15000)`).
- Save request URLs and rendered content as artifacts (`artifacts/<name>.requests.json`, `artifacts/<name>.dom.html`) for evidence.

### Agent-browser style helper (if present)

- Check `<helper> --help` first and record the usage; use it only per documented interface.
- Whatever the helper, redirect its output/screenshots to `artifacts/` and check its exit status.

## Cookie/auth state and task credentials

- Only use credentials that belong to the task (provided in metadata, discovered in the target's own files, or obtained through authorized testing of the target).
- Prefer setting cookies/headers explicitly for a single request over persisting browser profiles outside the workspace. Keep profiles in `scratch/`.
- Do not log passwords, session tokens, or cookies in artifacts; capture only what the evidence needs (e.g., a redacted request list or a screenshot).

## Evidence capture

- Screenshots: save PNGs to `artifacts/` and reference with `arona_record_evidence` (`kind: file` or `observation` tied to the call id that generated them). Describe what the image shows in your notes.
- DOM dumps and request lists: save to artifacts, register as `file` evidence with confidence `observed`.
- A screenshot alone is a UI snapshot — pair it with the underlying HTTP request/response or a reproducible command when it is load-bearing for a finding.

## Cleanup and limits

- Kill any lingering browser processes you started (`ps`, `pkill -u "$(id -u)" -f 'chrome-profile'` carefully — only your own).
- Large screenshots/profiles count against workspace quota: keep window sizes modest (e.g., 1280x900), delete unreferenced profile dirs (`scratch/chrome-profile`), and don't store full-page captures of huge pages without need.
- Browser commands can exceed `arona_bash` timeouts; wrap with `timeout 30s ...` and capture output to artifacts.
- If Chromium crashes or hangs repeatedly, stop retrying and use HTTP-level tools instead; note the blocker.

## Failure modes

- `error while loading shared libraries` / no sandbox support: report browser unavailable; do not install packages.
- TLS errors on lab targets: pass an ignore-certificates flag only when the tool supports it; otherwise fall back to `curl -k`.
- Empty screenshot with blank page: `--virtual-time-budget` too short, JS error, or page requires auth; inspect `.err` and DOM dump.
- Page requires login/CSRF: obtain form fields/token from the initial DOM, then script the POST (or use `curl` cookie jar) rather than idle waiting.
