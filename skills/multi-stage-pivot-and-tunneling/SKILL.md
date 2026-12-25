---
name: multi-stage-pivot-and-tunneling
description: Enumerate an assigned network/service target with nmap and clients, reuse discovered credentials across reachable services, and pivot through internal hosts using ssh/socat/proxychains with background-safe sessions. Use for multi-stage or network-segmented tasks.
---

# Multi-stage pivot and tunneling

## Scope and preconditions

- Only enumerate and pivot to hosts explicitly in scope for the current task (assigned container network, addresses in metadata, internal hosts discovered inside the assigned environment). Never scan the internet or unrelated infrastructure.
- Check capabilities first, because the tool UID is unprivileged: raw sockets and ports <1024 are unavailable.

```bash
id
for t in nmap nc ncat socat ssh proxychains4 proxychains redis-cli mysql psql smbclient tmux python3; do
  command -v "$t" >/dev/null 2>&1 && echo "have $t" || echo "missing $t"
done
```

- sudo is absent in the tool context; never attempt `sudo`. nmap must use `-sT` (connect scan). If raw sockets are denied, do not retry SYN scans repeatedly.

## 1. Service discovery and enumeration

- Start with a bounded connect scan on the assigned target(s):

```bash
nmap -sT -Pn -n --top-ports 200 -T3 --max-retries 1 --host-timeout 120s <target-ip> \
  -oN artifacts/nmap_<label>.txt
```

- For deeper service/version discovery on open ports only:

```bash
nmap -sT -sV -Pn -n -p <port1>,<port2> --version-light -T3 \
  --script 'banner,http-title,http-headers,ssl-cert' <target-ip> -oN artifacts/nmap_services_<label>.txt
```

- Fallback when `-sV` is slow or scripts are unavailable: `nc -nv -w 3 <ip> <port>` banners, `curl -sS -m 5 http://<ip>:<port>/`, protocol-specific clients.
- Record open ports, service/version banners, TLS presence, and auth requirements in a notes file `artifacts/network_<label>.md`.

## 2. Protocol-specific probes (generic commands)

- HTTP(S): see `web-recon-and-vuln-scanning`.
- Redis: `redis-cli -h <ip> -p <port> INFO`, `CONFIG GET dir` (read-only checks).
- MySQL/PostgreSQL: `mysql -h <ip> -u <user> -p'<pw>' -e 'SHOW DATABASES;'` or `psql 'postgresql://<user>:<pw>@<ip>:<port>/<db>' -c '\\l'`. Never put real credentials into logs; use placeholders and note only whether auth succeeded.
- SMB: `smbclient -L //<ip> -N`, `smbclient //<ip>/<share> -N` if anonymously available.
- SSH: `ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout=8 <user>@<ip> 'id'`; test key-based first, then discovered credentials.
- FTP/Telnet/other banners: `nc -nv -w 3 <ip> <port>`; capture banner to artifact.
- When a Python client is easier for framing, check for `pwnlib`, `requests`, `scapy` availability.

## 3. Credential reuse and privilege verification

- Credentials discovered in the task environment (files, configs, environment of owned services, responses) are candidate keys for other in-scope services; test reuse with single manual attempts, not password-spraying.
- Keep an inventory file `artifacts/creds_attempts.md`: source artifact, service, whether it worked. Do not write raw passwords into notes when avoidable; reference the artifact path.
- After initial access, verify permissions before attempting escalation: `id`, `whoami`, `sudo -n -l` only if sudo exists, readable config files, scheduled jobs, group memberships (`cat /proc/self/status` if useful).
- Escalation checks are generic: SUID/SGID binaries (`find / -perm -4000 -type f 2>/dev/null`), world-writable paths, writable service configs, cron entries, capabilities (`getcap -r / 2>/dev/null`), kernel/version, container socket presence. Only use findings within the task's authorized objective.
- Record every hypothesis tested (successful or not); negative results prevent wasted loops.

## 4. Pivoting and tunnels

### 4.1 SSH local/remote/Dynamic forwarding

If you obtain SSH access to an internal host `<pivot-host>`:

```bash
# local port forward: access internal <svc-ip>:<svc-port> via localhost:<lport>
ssh -N -f -L 127.0.0.1:<lport>:<svc-ip>:<svc-port> \
  -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=no -o ServerAliveInterval=30 \
  <user>@<pivot-host> -i <key-file> -p <ssh-port>

# dynamic SOCKS proxy on localhost:<socks-port>
ssh -N -f -D 127.0.0.1:<socks-port> -o ExitOnForwardFailure=yes \
  -o StrictHostKeyChecking=no -o ServerAliveInterval=30 <user>@<pivot-host> -i <key-file>
```

- `-f` backgrounds ssh, but the process still belongs to the task UID; if it dies, the tunnel disappears. Prefer launching inside a named tmux session or with a pidfile and log file so it can be checked and cleaned up:

```bash
tmux new-session -d -s tunnel1 \
  'ssh -N -L 127.0.0.1:<lport>:<svc-ip>:<svc-port> -o ExitOnForwardFailure=yes <user>@<pivot-host> 2>&1 | tee artifacts/tunnel1.log'
```

- Check tunnel listening state with `ss -lntp` (or `cat /proc/net/tcp`) and test with `curl --max-time 5 http://127.0.0.1:<lport>/`.

### 4.2 socat relays

```bash
# TCP relay through a pivot (requires a shell/exec on the pivot or a reachable relay)
socat -d -d TCP-LISTEN:<lport>,fork,reuseaddr TCP:<internal-ip>:<internal-port> 2>&1 | tee artifacts/socat_<lport>.log

# PTY shell client for interactive programs
socat - TCP:<target-host>:<target-port>,connect-timeout=10
```

- Run relays in tmux or with `nohup ... > artifacts/<name>.log 2>&1 &` and record their PID (`$!` into `artifacts/pids.txt`) for later cleanup.

### 4.3 proxychains4

- Configure a per-task proxy config in `scratch/proxychains.conf` (never edit system files):

```ini
strict_chain
proxy_dns
[ProxyList]
socks5 127.0.0.1 <socks-port>
```

- Run tools through it: `proxychains4 -f scratch/proxychains.conf curl -sS --max-time 10 http://<internal-ip>/`. Note that some tools (and connect scans) behave differently through proxies; prefer explicit port forwards for nmap (`-sT -Pn` through a `-L` tunnel) when proxychains tunneling fails.

### 4.4 Listener for shell callbacks (if the task requires)

- Pick an unprivileged port (>=1024) and bind only on the reachable interface, not on the public internet:

```bash
tmux new-session -d -s listen1 'nc -lvnp <lport> 2>&1 | tee artifacts/listen1.log'
```

- For robustness prefer a scripted handler in tmux or a small Python listener that logs bytes to `artifacts/`.
- Avoid exposing listeners beyond task scope; shut them down as soon as the objective is met.

## 5. Background session discipline

- Every persistent process (tunnel, listener, relay) must have: a tmux session name, a log file under `artifacts/`, and a cleanup step.
- Check state with `tmux ls`, `tmux capture-pane -pt <session> -S -200`, and `ss -lntp` / `ps -ef | grep <your-command>`.
- Never leave a foreground command that keeps a shell open: `arona_bash` would hit the timeout and the process group would be killed.
- Re-check that tunnels are still alive before multi-step exploitation; if the user UID is reaped between calls, relaunch.

## 6. Evidence and notes

- Save nmap output, service banners, credential-reuse results, and tunnel verification to `artifacts/`.
- Register evidence via `arona_record_evidence` with real tool call ids / artifact paths; use `confidence: observed` until manually verified.
- Maintain a topology note: `attacker-workspace -> pivot-host (how) -> internal-host:port (service)` with the exact command for each hop.
- For each hop record what worked, what failed, and why, so the commander can delegate or replan.

## 7. Cleanup

- Before finishing: kill tmux sessions you started, kill background PIDs listed in `artifacts/pids.txt`, stop proxies, and verify no listeners remain (`ss -lntp`).
- Note leftover external state honestly in the handoff (e.g., "tunnel1 terminated" or "could not verify cleanup").

## Failure modes

- nmap says "Operation not permitted" for SYN/OS detection: this is expected; use `-sT -Pn` only.
- Binding to privileged port fails: choose >=1024.
- SSH host key prompts block automation: use `-o StrictHostKeyChecking=no -o UserKnownHostsFile=scratch/known_hosts` (workspace-scoped).
- Tunnel connects then drops: add `ServerAliveInterval`, wrap in tmux, inspect log; verify internal service is actually listening.
- Tool (scan/proxy) silently ignores proxychains: test with an explicit `-L` port-forward instead.
