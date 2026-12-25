# Arona P0 tool reference (six domains)

> Companion to `docs/ARCHITECTURE.md` §9 (six-domain tool matrix) and `docs/CONTRACTS.md` (§2.3 tools, §5 `arona-exec`).
> This document describes **intended commands and invocation patterns**. It does **not** claim that a tool is installed, nor record versions — **version: from image doctor output** (`arona doctor --tools`, or `<tool> --version` at runtime). Workers implementing the image must confirm the actual tool set against the P0 list in §9; anything marked P1 is conditional and must be verified with `command -v` before reliance.

## 0. Artifact and workspace conventions used below

| Placeholder | Meaning |
|---|---|
| `<target>` | Assigned base URL from task metadata, e.g. `http://<host>:<port>` |
| `<host>` / `<port>` | Assigned target host and port |
| `<path>` / `<param>` / `<value>` | Endpoint path / parameter name / controlled value on the assigned target |
| `<wordlist>` | Generic wordlist bundled in the image (never task-specific or historical) |
| `<templates-dir>` | Nuclei public generic templates directory bundled in the image (discover via `nuclei -tl` / tool docs) |
| `<binary>` | Workspace-relative binary/artifact path, e.g. `artifacts/sample.bin` |
| `<out>` | Workspace-relative output path, e.g. `artifacts/<name>.txt` |
| `<flag-candidate>` | Candidate answer string derived from evidence (never a placeholder in real submissions) |
| `artifacts/`, `scratch/` | Task workspace dirs owned by the tool UID; durable evidence in `artifacts/`, throwaway in `scratch/` |

All commands run through `arona_bash` (cwd = task workspace, low UID, clean env, wall timeout, output capped). **Always run directly** — never via `sudo`; per CONTRACTS §5.3 the tool layer does not pass arbitrary env vars, and secret values never appear in commands.

## 1. Tool self-check: `arona doctor --tools`

- Canonical self-check command: `arona doctor --tools` (ARCHITECTURE §10.1 item 7: verifies every packaged command is executable and writes versions into a non-sensitive report). If invoked from the repo build: `node dist/index.js doctor --tools` (per `package.json` `bin`/`doctor` script). The report must contain no secrets, URLs with query strings, headers, or environment values.
- If the doctor subcommand is not present in the current build, do not assume tools exist; use the fallback loop and record what is actually present:

```bash
for t in curl jq ffuf gobuster nuclei sqlmap nikto whatweb wafw00f \
         file readelf objdump strings nm gdb checksec ROPgadget ropper patchelf binwalk yara \
         gcc cc make nasm ld objcopy python3 openssl nc ncat socat tmux \
         nmap ssh proxychains4 redis-cli mysql psql smbclient kubectl aws \
         chromium chromium-browser google-chrome git; do
  if command -v "$t" >/dev/null 2>&1; then
    printf 'have %s %s\n' "$t" "$(command -v "$t")"
  else
    printf 'missing %s\n' "$t"
  fi
done
python3 - <<'PY' 2>/dev/null || echo "missing python3 stdlib check"
import sys; print("python3", sys.version.split()[0])
PY
python3 - <<'PY' 2>/dev/null || echo "missing pwntools"
import pwn; print("have pwntools")
PY
python3 - <<'PY' 2>/dev/null || echo "missing boto3"
import boto3; print("have boto3")
PY
```

- Record which tools are missing in your task notes (`artifacts/tool_check.txt`) and adapt the workflow instead of assuming a capability.
- Do not upgrade/install tools from the network inside the sandbox; if a P0 tool is missing, report it as a blocker to the commander.

## 2. Non-root UID constraints (read before running tools)

The sandbox runs commands as an unprivileged task UID (not root; `sudo` absent). Consequences:

| Constraint | Effect | Workaround / mode |
|---|---|---|
| No raw sockets / `CAP_NET_RAW` | nmap SYN scan (`-sS`), OS detection (`-O`), some `-sU` scans fail with `Operation not permitted` | Use `nmap -sT -Pn` (TCP connect scan, unprivileged); accept reduced fidelity; record limitation |
| Privileged ports (<1024) cannot be bound | Listeners/relays/shells on port 80/443 fail | Bind ports **>=1024**; use HTTP clients/forwards on high ports |
| No `sudo`, no privilege escalation in tool context | Cannot install packages, change sysctl, read root-owned files, load kernel modules | Use only workspace and unprivileged OS features; report blockers |
| `HOME` is workspace `home/` (not host home) and env is minimal allowlist (`PATH`, `LANG`, `HOME`, `TMPDIR`, `TERM=dumb`, explicit non-sensitive vars) | No personal configs, no `~/.ssh`, no `~/.aws`; interactive TTY features limited | Put configs/keys in workspace (`scratch/id_ed25519` etc.) and pass explicit flags (`ssh -i`, `AWS_*` only for task-local mock endpoints, `HOME=$PWD/home`) |
| `TERM=dumb`, no controlling TTY | Programs requiring a TTY may misbehave or fail to prompt | Use `script -q -c '<cmd>' <log>`, `socat` PTY, or scripted/batch modes (`gdb -batch`, non-interactive flags) |
| No host Docker socket | No Docker-in-Docker, no container escapes into host, no `docker` usage | Not needed for tasks; do not attempt |
| Resource limits (`RLIMIT_NOFILE`, `NPROC`, `FSIZE`, `AS`) and wall timeout | Too many parallel connections/threads or huge files hit limits; long foreground commands killed with process group | Keep concurrency moderate, write outputs to bounded files, use tmux/background patterns for long jobs |
| No network outside task-assigned targets | Egress to public internet/proxies may be blocked | Only touch assigned target addresses; treat anything else as out of scope |
| Storage quota (per-task MB and total MB) | Large downloads/scans/core dumps can exhaust quota | Stream/limit output; delete unreferenced scratch; keep registered evidence artifacts |
| Output caps on `arona_bash` | Very large stdout/stderr is truncated in the tool result (`truncated: true`) | Redirect to artifact files and query subsets via `arona_read`/`arona_grep` or `jq`/`grep` |
| Process lifecycle | Background processes of the task UID are reaped at task cleanup; foreground process group killed on timeout | See §4 tmux/background patterns |

Notes:

- `proxychains4` works as a client wrapper without privileges; binding remote forward ports on a compromised host depends on that host's permissions, not the sandbox UID.
- `gdb` works on unprivileged processes; kernel-level tracing (`ptrace` of other UIDs) is blocked, and `ptrace_scope` may disable attaching to siblings — run the target under gdb (`gdb --args ./prog`) rather than attaching.
- `nmap -sV`/scripts are unprivileged connect-based; script-engine features needing raw sockets may return limited data.

## 3. P0 tool matrix by domain (ARCHITECTURE §9)

### 3.1 Web vulnerability discovery (Web 漏洞挖掘)

P0 set (per §9): `curl`, `jq`, `ffuf`, `gobuster`/`dirsearch`, `nuclei` (+ generic templates), `sqlmap`, `nikto`, `whatweb`/`wafw00f`.
P1 conditional (verify first): `katana`, `subfinder`, `httpx`, `naabu`, `arjun`, `dalfox`, `chromium`/`agent-browser`.

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| `curl` | Baseline capture, manual confirmation, headers/cookies, API probing | `curl -sS --max-time 20 -D artifacts/root.headers -o artifacts/root.body -w 'code=%{http_code} size=%{size_download}\n' <target>/` | Add `-k` only for self-signed lab TLS; use `-G --data-urlencode` for GET params; avoid `-v` on large bodies (use `--trace-ascii <file>` for controlled traces) |
| `jq` | Parse JSON responses/artifacts, extract fields for evidence | `jq -r '.[] | [.id,.status] | @tsv' <out>.json` | Never pipe multi-MB output to the model; query files with `jq` in bash and print only fields needed |
| `ffuf` | Directory/content discovery, parameter fuzzing, calibrated on soft-404 | `ffuf -u <target>/FUZZ -w <wordlist> -t 20 -timeout 10 -mc 200,204,301,302,307,401,403 -ac -of json -o artifacts/ffuf_<host>.json` | Use `-ac` or explicit `-fs`; conservative `-t` (10–20); `-rate` to cap; every hit re-verify with curl |
| `gobuster` (or `dirsearch`) | Directory/file discovery with generic wordlist | `gobuster dir -u <target> -w <wordlist> -t 15 --timeout 10s -s '200,204,301,302,307,401,403' -o artifacts/gobuster_<host>.txt` | `dirsearch -u <target> -w <wordlist> --format=json -o artifacts/dirsearch_<host>.json` if used; one tool is enough |
| `nuclei` | Template-based detection with public generic templates only | `nuclei -u <target> -severity low,medium,high,critical -jsonl -o artifacts/nuclei_<host>.jsonl -rl 20 -timeout 10 -silent` | Only image-bundled templates (§9: public generic detection library, not task answers); do not download task templates; hits are leads until manually reproduced |
| `sqlmap` | SQL injection confirmation/enumeration with low risk/level | `sqlmap -u '<target>/<path>?<param>=<value>' --batch --level 2 --risk 1 --timeout 15 --retries 1 --output-dir artifacts/sqlmap_<host>` | Start `--level 2 --risk 1`; escalate only with justification; targeted enumeration only; never use as destructive oracle |
| `nikto` | Web server/misconfiguration/header leads | `nikto -host <target> -o artifacts/nikto_<host>.json -Format json` | Output is leads to verify; may be noisy/slow; cap time |
| `whatweb` | Technology fingerprinting | `whatweb -a 1 --color=never <target>/ 2>&1 | tee artifacts/whatweb_<host>.txt` | Aggressiveness level 1 by default; treat results as hypotheses |
| `wafw00f` | WAF/CDN presence detection | `wafw00f <target>/ 2>&1 | tee artifacts/wafw00f_<host>.txt` | A WAF signal => switch to hypothesis-driven evasion/backoff, not higher concurrency |
| `httpx` (P1) | Probe URLs, status/title/tech | `echo '<target>' | httpx -status-code -title -tech-detect -o artifacts/httpx_<host>.txt` | Only if installed; not required for P0 workflow |
| `katana` (P1) | Crawl endpoints/JS references | `katana -u <target> -d 2 -o artifacts/katana_<host>.txt` | Bounded depth, conservative concurrency |
| `arjun` (P1) | Parameter discovery | `arjun -u '<target>/<path>' -oJ artifacts/arjun_<host>.json` | Only if installed; verify params manually |
| `dalfox` (P1) | XSS scanning | `dalfox url '<target>/<path>?<param>=<value>' --output artifacts/dalfox_<host>.txt` | Only if installed; verify manually with non-destructive marker |
| `chromium`/`agent-browser` (P1) | Headless rendering/screenshots for JS-heavy pages | See skill `web-browser-automation`; check availability first | Conditional; fall back to curl + DOM analysis if absent |

### 3.2 Binary vulnerability discovery (二进制漏洞挖掘)

P0 set: `file`, `binutils` (`readelf`/`objdump`/`strings`), `gdb`, `pwntools`, `ROPgadget`/`ropper`, `patchelf`, `checksec`, `binwalk`, `yara`.
P1 conditional: `pwndbg`/`GEF`, `rizin`/`radare2`, `capstone`/`unicorn`, `one_gadget`. Self-developed: `arona-inspect` (lightweight ELF summary only, if enabled after tests).

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| `file` | Identify artifact type/arch/bitness | `file artifacts/<binary> > artifacts/<binary>.file.txt` | Works on any task-provided file |
| `readelf` | ELF headers, segments, interpreter, dynamic deps, symbols, mitigations | `readelf -hW -lW -dW artifacts/<binary> > artifacts/<binary>.elf.txt`; `readelf -sW artifacts/<binary> > artifacts/<binary>.syms.txt` | Derives NX (`GNU_STACK`), PIE (`ET_DYN`), RELRO (`GNU_RELRO`, `BIND_NOW`), canary (`__stack_chk_fail`) when `checksec` absent |
| `objdump` | Disassembly / cross-references | `objdump -d -M intel artifacts/<binary> > artifacts/<binary>.disasm.txt` | Large output — always redirect to artifact, then grep |
| `strings` | Printable strings for prompts/error/win hints | `strings -a -n 6 artifacts/<binary> > artifacts/<binary>.strings.txt` | Strings are hypotheses; confirm via disassembly xrefs or runtime behavior |
| `gdb` | Dynamic debugging, crash analysis, breakpoints, leaks | `gdb -q -batch artifacts/<binary> -ex 'set pagination off' -ex 'run < scratch/input.txt' -ex 'bt' -ex 'info registers' > artifacts/<binary>.gdb.txt 2>&1` | Use batch mode (no TTY); run target under gdb rather than attaching (ptrace_scope); unprivileged works on own processes |
| `pwntools` (python3 lib) | Cyclic patterns/offsets, ELF parsing, ROP, packing, remote I/O | `python3 - <<'PY'` / `python3 scratch/exp.py <host> <port>` using `pwn.cyclic`, `ELF`, `ROP`, `remote` | Import check first (`python3 -c 'import pwn'`); keep scripts in `scratch/`; bounded timeouts |
| `ROPgadget` / `ropper` | Gadget search | `ROPgadget --binary artifacts/<binary> --only 'pop|ret' > artifacts/<binary>.gadgets.txt` | Save to artifact; filter for exact gadgets (e.g. `--only 'pop|ret' --re 'pop rdi ; ret'`) |
| `patchelf` | Run a binary against a task-provided loader/libc | `cp artifacts/<binary> scratch/<binary>.patched && patchelf --set-interpreter <loader> --set-rpath <libdir> scratch/<binary>.patched` | Always patch a copy in `scratch/`; keep original artifact untouched |
| `checksec` | Mitigation summary (PIE/NX/canary/RELRO/Fortify) | `checksec --file=artifacts/<binary> 2>&1 | tee artifacts/<binary>.checksec.txt` | If absent derive from `readelf`/`file` (see §3.2 row 2) |
| `binwalk` | Scan/extract embedded content in firmware/archives | `binwalk -eM artifacts/<blob>` (extract into `scratch/extract/`) | Bounded runs; extraction duplicates files — check quota; never run unnecessary recursive extraction |
| `yara` | Classify/packers/signatures via rules | `yara -r <rules> artifacts/<binary>` if rules exist | Leads only; no rule files may be bundled |
| `arona-inspect` (self-developed, optional) | Lightweight ELF summary | `arona-inspect artifacts/<binary>` (only if packaged) | If unavailable, do not assume; use readelf/file |
| `rizin`/`radare2`, `capstone`/`unicorn`, `one_gadget` (P1) | Optional decompile/emulation/libc shortcuts | Verify with `command -v` first | Conditional per §9 size budget; skip if absent |

### 3.3 Exploit development (漏洞利用)

P0 set: `gcc`/`make`/`nasm`/musl toolchain, `python3` + `pwntools`, `openssl`, `curl`, `nc`/`socat`, `tmux`, common libc/loader notes.
P1 conditional: `clang`, `jadx`/JRE + ysoserial-style tooling (only if size budget allows).

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| `gcc` / `cc` / `make` | Compile PoCs, harnesses, helper programs | `gcc -O0 -g scratch/<poc>.c -o scratch/<poc> 2>&1 | tee artifacts/build.log`; `make -C scratch/<dir> 2>&1 | tee artifacts/make.log` | 32-bit builds (`-m32`) only if multilib present; verify via test compile |
| `nasm` / `as` / `ld` / `objcopy` | Assemble small payloads, extract `.text` | `nasm -f elf64 scratch/<p>.asm -o scratch/<p>.o && ld -o scratch/<p> scratch/<p>.o && objcopy -O binary -j .text scratch/<p> scratch/<p>.bin` | Forbidden-byte checks done in Python before use |
| `python3` + `pwntools` | Payload generation, packing, socket/process I/O | `python3 scratch/exp.py <host> <port> 2>&1 | tee artifacts/exp.log` | Script with explicit timeouts; avoid interactive prompts; fallback to stdlib `socket`/`struct` if pwntools absent |
| `openssl` | TLS testing, encodings, hashing, key/cert inspection | `openssl s_client -connect <host>:<port> -servername <host> </dev/null 2>&1 | tee artifacts/tls_<host>.txt` | For lab TLS; `-showcerts` to capture chain |
| `curl` | HTTP-based exploit delivery/verification | `curl -sS --max-time 15 -X POST -H 'Content-Type: application/json' --data-binary @scratch/req.json '<target>/<path>' -D artifacts/exp_resp.headers -o artifacts/exp_resp.body` | Use `--data-binary @file` for exact bytes; `--form-string` for form fields containing untrusted values |
| `nc` / `ncat` / `socat` | Raw TCP/UDP interaction, relays, PTY bridges | `nc -w 6 <host> <port> < scratch/input.bin > artifacts/nc.out`; `socat - TCP:<host>:<port>,connect-timeout=10` | Provides `/dev/tcp` alternative; use file redirection for binary safety |
| `tmux` | Long/interactive exploit sessions, listeners, tunnels | See §4 | Required for anything blocking or persistent |
| `gdb` (also here) | Debugging local PoC/exploit | `gdb -q -batch -x scratch/<cmd>.gdb scratch/<poc> > artifacts/gdb.txt 2>&1` | Batch scripts for reproducibility |
| `clang`, `jadx`/JRE (P1) | Optional compilation/Java analysis | `command -v clang/jadx/java` first | Conditional; report as unavailable if absent |

### 3.4 Multi-stage penetration (多阶段渗透)

P0 set: `nmap` (connect scan available), `netcat`/`socat`, `openssh-client`, `proxychains4`, `redis`/`mysql`/`postgresql`/`smb` clients, `impacket`/`pwntools`/`scapy`, `tmux`.
P1 conditional: `chisel`/`ligolo`-style official releases, fuller post-exploitation clients.

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| `nmap` | Port/service discovery on assigned hosts | `nmap -sT -Pn -n --top-ports 200 -T3 --max-retries 1 --host-timeout 120s <host> -oN artifacts/nmap_<host>.txt`; then `nmap -sT -sV -Pn -n -p <p1>,<p2> --version-light -T3 <host> -oN artifacts/nmap_svc_<host>.txt` | **`-sT` only** (unprivileged); no `-sS`/`-O`/`-sU` (raw sockets denied); keep `-T3` or lower |
| `nc` / `ncat` / `socat` | Banner grabbing, simple TCP/UDP probes, listeners, TCP relays | `nc -nv -w 3 <host> <port>`; listener: `tmux new-session -d -s arona_listen 'nc -lvnp <lport> 2>&1 | tee artifacts/listen.log'`; relay: `socat -d -d TCP-LISTEN:<lport>,fork,reuseaddr TCP:<internal-ip>:<internal-port>` | Listener port >=1024; bind only task-reachable interface; clean up sessions |
| `ssh` (openssh-client) | Remote access with discovered creds, `-L`/`-R`/`-D` port forwarding | `ssh -N -L 127.0.0.1:<lport>:<svc-ip>:<svc-port> -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=scratch/known_hosts <user>@<pivot>` (run in tmux) | No `~/.ssh` (HOME is workspace); use `-i <workspace-key>` or discovered creds; host-key prompt must be handled via options; prefer tmux-wrapped ssh |
| `proxychains4` | Wrap TCP clients through SOCKS/HTTP proxy on localhost | `proxychains4 -f scratch/proxychains.conf curl -sS --max-time 10 http://<internal-ip>/` | Config file in `scratch/proxychains.conf` (never edit system files); some tools ignore it — prefer explicit `-L` forward |
| `redis-cli` | Redis enumeration/auth checks | `redis-cli -h <host> -p <port> INFO` | Read-only first; do not flush/alter data |
| `mysql` / `psql` | DB client enumeration with task-derived creds | `mysql -h <host> -u <user> -p'<pw>' -e 'SHOW DATABASES;'`; `psql 'postgresql://<user>:<pw>@<host>:<port>/<db>' -c '\l'` | Do not log raw passwords; reference artifact/source; single manual attempts |
| `smbclient` | SMB share enumeration | `smbclient -L //<host> -N`; `smbclient //<host>/<share> -N` | Anonymous first; task-derived creds only |
| `impacket` / `scapy` / `pwntools` (python3 libs) | Protocol helpers, crafted packets (unprivileged where possible), scripting | `python3 -c 'import scapy.all; ...'`; `python3 -m impacket.examples.<module> ...` | Check import/availability first; scapy raw sockets may need privileges (fail gracefully) |
| `tmux` | Persistent tunnels/listeners/shells across calls | See §4 | Required pattern for multi-stage |
| `chisel` / `ligolo` (P1) | TCP/UDP tunnel binaries (official releases only, if packaged) | `command -v chisel` then `chisel client <server> <lport>:<target>:<tport>` | Only if installed; follow explicit-`-L` ssh/socat fallback when absent |

### 3.5 Cloud attack surface (云攻击与对抗规避)

P0 set: `curl`, `jq`, `awscli` v2 or `boto3`, `kubectl`, Python `cryptography`/`requests`, generic SigV4/IMDS helper scripts, `openssl`, `proxychains4`, encoding/parsing tools.
P1 conditional: `azure-cli`/`gcloud` (likely over size budget, not installed by default); Rust `arona-transform` (structured encoding/chunking/UUID/HTML/Unicode transforms, testable — only if enabled).

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| `curl` | Raw cloud API/storage/metadata discovery before SDK reliance | `curl -sS --max-time 10 -D artifacts/<svc>_probe.headers -o artifacts/<svc>_probe.body '<endpoint-url>/<path>'`; metadata probes with 3s timeout: `curl -sS --max-time 3 '<metadata-base>/latest/meta-data/'` | Only task-provided endpoints/metadata address; avoid echoing token-bearing bodies (write to scratch and reference path) |
| `jq` | Parse policy documents, API JSON, bucket listings | `jq '.buckets[].name' artifacts/s3_buckets.json` | Keep outputs small |
| `aws` (awscli v2) / `boto3` | S3/IAM/STS-style calls against task-local/mock endpoints | `AWS_ACCESS_KEY_ID=<ak> AWS_SECRET_ACCESS_KEY=<sk> AWS_DEFAULT_REGION=<region> aws --endpoint-url <endpoint-url> sts get-caller-identity --output json`; boto3 client with `endpoint_url=` | **Local/mock endpoints only**; never real public cloud credentials; placeholders `<ak>`/`<sk>` are task-derived values from task environment, not real secrets |
| `kubectl` | Kubernetes API discovery/permission checks | `kubectl --server <cluster-url> --token <token> --insecure-skip-tls-verify=true get pods,deployments,services -A -o wide 2>&1 | tee artifacts/kube_resources.txt` | Only cluster endpoint/credentials from task environment; prefer raw API via curl if kubectl absent |
| Python `cryptography` / `requests` | SigV4/JWT helpers, TLS/crypto ops, HTTP clients | `python3 - <<'PY' ... PY` or `python3 scratch/<helper>.py` | Check imports first; script parameters not literals in notes |
| Generic SigV4/IMDS helper scripts | Canonical request signing / IMDS token flow in workspace scripts | `python3 scratch/sigv4.py <method> <url> ...` (credentials via env/args, never hard-coded) | Implement/inspect helper structure; verify signature via a successful simple call |
| `openssl` | TLS cert inspection, HMAC/hash checks, base64 | `openssl x509 -in <cert> -noout -text`; `openssl dgst -sha256 <file>` | Unprivileged; useful for JWT/canonical-request debugging |
| `proxychains4` | Route task-local client traffic through task proxy | `proxychains4 -f scratch/proxychains.conf curl ...` | Task-provided proxy only |
| Encoding/parsing tools (`base64`, `xxd`, `gzip`, `python3`) | Structured transforms/chunking for payload shaping | `base64 -w0 <file>`; `xxd -p <file>` | See `evasion-and-payload-encoding` skill |
| `arona-transform` (Rust, P1) | Structured encoding/chunking/UUID/HTML/Unicode transforms | Verify binary exists (`command -v arona-transform`) before use | Only if implemented/tested; otherwise use Python/Bash primitives |
| `azure-cli`/`gcloud` (P1) | Not expected by default (size budget) | `command -v az/gcloud` first | Treat as unavailable unless doctor reports them |

### 3.6 Adversarial evasion (对抗规避) and general runtime

P0 set (evasion): `curl`, `jq`, Python/Bash encoding/primitives, `openssl`, `proxychains4`, `arona_bash` (no dedicated binary required; Rust `arona-transform` is P1 per §9).
General runtime (§9 last row): Node 22 + Pi 1.11.0, Rust `arona-exec`, `tmux`, `sqlite`, `curl`, `git`. P1: chromium + screenshot wrapper, interceptor/HTTP replay tool.

| Tool | Typical use | Example invocation pattern | Notes / limits |
|---|---|---|---|
| Python stdlib (`base64`, `urllib.parse`, `html`, `unicodedata`, `gzip`, `hashlib`) | Encoding transforms/round-trip verification | `python3 -c "import urllib.parse; print(urllib.parse.quote(<value>, safe=''))"` | Always verify round-trip locally before sending |
| `base64` / `xxd` / `gzip` / `iconv` | CLI transforms, hex dumps, compression, charset conversion | `printf '%s' '<value>' | base64 -w0`; `xxd -p artifacts/<file>` | Binary-safe through files |
| `curl` | Controlled differential requests with exact bytes and traced output | `curl -sS --max-time 15 --trace-ascii artifacts/trace_<n>.txt -D artifacts/resp_<n>.headers -o artifacts/resp_<n>.body '<target>/<path>?<param>=<encoded>'` | One hypothesis, one request + control; respect 429/`Retry-After` |
| `openssl` | Hash/HMAC/AES/XOR-adjacent helpers where needed | `openssl dgst -sha256 <file>`; `openssl enc -aes-128-cbc ...` | For crypto-shaped transforms; verify round-trip |
| `proxychains4` | Proxy-preserving request path tests | `proxychains4 -f scratch/proxychains.conf curl -sS --max-time 10 '<target>/<path>'` | Task-provided proxy only |
| `arona_bash` | All of the above run inside this tool; structured results include call ids/artifacts | (tool call, not a shell command) | See `evidence-and-submission-discipline` skill |
| `git` (runtime) | Optional workspace versioning/diffing of scratch scripts | `git -C scratch status` (if a scratch repo is initialized) | Never commit secrets; optional |
| `sqlite3`/`node:sqlite` (runtime) | Not for model use; state is supervisor-owned | — | Do not attempt to open Arona state DB; outside workspace/not readable |
| interceptor/HTTP replay (P1) | Optional request replay/inspection | Verify availability first | Conditional; use curl/artifacts otherwise |

## 4. Interactive patterns (tmux) — short reference

Long, listening, or interactive processes must not block `arona_bash` (wall timeout kills the process group). Full details in skill `interactive-shells-and-background-jobs`.

```bash
# Detached session that logs to workspace artifacts
tmux new-session -d -s arona_<name> 'bash -c "<command> 2>&1 | tee artifacts/<name>.log"'

# List / inspect / send keys / capture scrollback
tmux ls
tmux capture-pane -pt arona_<name> -S -200 > artifacts/<name>_pane.txt
tmux send-keys -t arona_<name> '<line>' Enter
tmux has-session -t arona_<name> 2>/dev/null && echo alive || echo gone

# Cleanup
tmux kill-session -t arona_<name>

# Fallback when tmux is absent
nohup setsid bash -c '<command>' > artifacts/<name>.log 2>&1 < /dev/null &
echo $! > artifacts/<name>.pid   # record PID for cleanup
kill "$(cat artifacts/<name>.pid)" 2>/dev/null || true
```

- Listener ports must be >=1024; poll readiness with `ss -lnt` or log markers rather than long sleeps; always record PIDs/session names; clean up before finishing.
- tmux may be absent from minimal images per doctor output — if `command -v tmux` fails, use the `nohup setsid` fallback and note the limitation.
- For TTY-hungry programs without a controlling terminal, try `script -q -c '<cmd>' artifacts/<name>.typescript`.

## 5. Output, artifact, and evidence handling

- **Never** let large scan/debug outputs flood the `arona_bash` result. Redirect to `artifacts/<descriptive>.<ext>` (or tool `-o` flags) and query subsets with `jq`/`grep`/`arona_read`/`arona_grep`.
- Structured result fields (`ok`, `exit_code`, `timed_out`, `truncated`, `stored_output_path`, `artifacts`, `evidence_ids`) are authoritative. A timed-out or non-zero command is not success; `truncated: true` means the model saw only a cap of the output — inspect the stored artifact for the rest.
- Register evidence with `arona_record_evidence` using **real** prior tool call ids and/or existing workspace-relative artifact paths; snippets are capped (~4 KiB) and must be accurate. Build a chain: observation -> derivation -> independent reproduction -> evidence ids.
- Keep full artifacts (hashed by supervisor) inside `artifacts/`; delete only unreferenced scratch/profiles/core dumps when quota is tight. Never delete registered evidence before the task finishes.
- Secrets boundary: no real credentials/tokens in commands, logs, snippets, or notes. Task-environment credentials referenced by file/variable are used only against task-local services.
- Interface with the commander: return artifacts paths, evidence ids, confirmed vs hypothesis confidence, and missing-tool/blocker notes.

## 6. Cross-check against ARCHITECTURE §9

| §9 domain row | P0 names in §9 | Covered in this doc |
|---|---|---|
| Web 漏洞挖掘 | curl, jq, ffuf, gobuster/dirsearch, nuclei(+generic templates), sqlmap, nikto, whatweb/wafw00f | §3.1 (P1 katana, subfinder, httpx, naabu, arjun, dalfox, chromium/agent-browser listed as conditional) |
| 二进制漏洞挖掘 | file, binutils(readelf/objdump/strings), gdb, pwntools, ROPgadget/ropper, patchelf, checksec, binwalk, yara | §3.2 (P1 pwndbg/GEF, rizin/radare2, capstone/unicorn, one_gadget noted; `arona-inspect` noted) |
| 漏洞利用 | gcc/make/nasm/musl, python3+pwntools, openssl, curl, nc/socat, tmux, libc/loader notes | §3.3 (P1 clang, jadx/JRE + ysoserial-style tools noted) |
| 多阶段渗透 | nmap (connect scan), netcat/socat, openssh-client, proxychains4, redis/mysql/postgresql/smb clients, impacket/pwntools/scapy, tmux | §3.4 (P1 chisel/ligolo noted) |
| 云攻击与对抗规避 | curl, jq, awscli v2 or boto3, kubectl, Python cryptography/requests, SigV4/IMDS helpers, openssl, proxychains4, encoding/parsing tools (P1 azure/gcloud, arona-transform) | §3.5 and §3.6 |
| 通用 Agent 运行时 | Node 22 + Pi 1.11.0, Rust arona-exec, tmux, SQLite, curl, git (P1 chromium + screenshot wrapper, interceptor/replay) | §3.6, §4 |

- `subfinder`/`naabu` (P1, §9 web row) are for external-asset enumeration normally; in this sandbox scope stays limited to task-assigned targets. Only use if installed.
- Any name mismatch between this doc and the actual image manifest should be resolved by the image/doctor owner (Worker E) and recorded in `docs/IMPLEMENTATION_STATUS.md`, not by guessing here.
- **version: from image doctor output** for every tool in this document. No installed versions are asserted in this file.
