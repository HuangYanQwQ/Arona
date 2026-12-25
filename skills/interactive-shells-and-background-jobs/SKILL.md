---
name: interactive-shells-and-background-jobs
description: Run long-running, listening, or interactive processes safely in the Arona workspace with tmux, nohup, setsid, and socat, capture logs into workspace artifacts for evidence, poll them with bounded waits, and clean them up. Use when a command would otherwise block, time out, or need back-and-forth input.
---

# Interactive shells and background jobs

## Why this matters

- `arona_bash` is synchronous with a bounded wall timeout (default in the tens of seconds; configurable up to a hard ceiling). Any foreground process that waits for input, stays listening, sleeps indefinitely, or takes longer than the timeout is killed together with its process group when the timeout fires.
- The tool UID is unprivileged: only ports >= 1024 can be bound, no sudo, no raw sockets, no Docker socket.
- Persistent processes survive across `arona_bash` calls only if they are detached from the calling shell's process group / session (tmux, `setsid`, or `nohup`), and the supervisor will reap leftover processes of the task UID at task cleanup. Do not rely on a process surviving to the end of the task without re-checking.
- All outputs that matter for evidence must be written to files inside the workspace (`artifacts/`), because the model only sees truncated tool output and tool call ids; files are what `arona_record_evidence` can hash and reference.

## 0. Quick capability check

```bash
command -v tmux && tmux -V
command -v setsid; command -v nohup; command -v socat; command -v script
```

- If `tmux` is missing, use `setsid`/`nohup` with log redirection (below). Do not assume `tmux` control mode or `expect` exists.

## 1. Choosing a pattern

| Need | Pattern |
|---|---|
| One-shot command taking longer than a few seconds but bounded | Run with `timeout <n>s <cmd> > artifacts/<name>.log 2>&1` in foreground; inspect log afterwards. |
| Listener / server / tunnel that stays up | tmux detached session, or `nohup setsid <cmd> > artifacts/<name>.log 2>&1 & echo $! > artifacts/<name>.pid` |
| Interactive program with prompts (menu, shell, gdb REPL, SQL client) | tmux session + `send-keys` + `capture-pane` |
| Binary-safe payload exchange over TCP | Python socket/pwntools script with explicit timeouts; or `socat`/`nc` with input/output files |
| A command that hangs unexpectedly | Do not retry forever; diagnose with `ps`, check whether it is reading stdin, and use tmux next time |

## 2. tmux patterns (preferred for interactive work)

Use unique session names (prefix `arona_` plus a short purpose, e.g. `arona_listen`, `arona_exp1`). Check for leftovers with `tmux ls`.

### Start a detached session that keeps a log

```bash
tmux new-session -d -s arona_<name> 'bash -c "<command> 2>&1 | tee artifacts/<name>.log; sleep 2"'
```

- Keep the trailing `sleep` small or omit the outer `bash -c` if you want the pane to close on exit; a dead pane leaves the session without a process. Use `tmux kill-session -t arona_<name>` for cleanup.
- To run a listener: `tmux new-session -d -s arona_listen 'nc -lvnp <port> 2>&1 | tee artifacts/listen.log'`.

### Send input and read output

```bash
tmux send-keys -t arona_<name> '<line>' Enter
sleep 1
tmux capture-pane -pt arona_<name> -S -200 > artifacts/<name>_pane.txt
```

- `capture-pane` `-S -200` grabs the last 200 lines of scrollback; write it to an artifact so you can grep/jq it.
- When sending special keys, use tmux key names (`Enter`, `C-c`, `C-d`, `Escape`).
- For a live shell, give the shell a prompt marker to know when it's ready, e.g. `echo READY` after start, and poll with bounded `sleep 1` issues inside a single `arona_bash` call (e.g., `for i in 1..10; do tmux capture-pane ... | grep -q READY && break; sleep 1; done`). Do not block for minutes in one call.
- To check whether the session is alive: `tmux has-session -t arona_<name> 2>/dev/null && echo alive || echo gone`.

### Interactive shell caveat

- A shell obtained through an exploit inside tmux is still a live process; record the exact steps/artifacts you used, copy important output to `artifacts/<name>.txt` (via `capture-pane` or by redirecting commands inside the shell to files on the target, then retrieving them), and close the session when done or when evidence is captured.
- If the tmux server has no TTY (`TERM=dumb`), programs needing a TTY for prompts may misbehave. `script -q -c '<cmd>' artifacts/<name>.typescript` can allocate a pseudo-TTY. `socat` PTY pairs (`socat -d -d pty,raw,echo=0,link=scratch/pt1 -`) may help for specific relay cases; verify device paths exist before use.

## 3. setsid / nohup patterns (when tmux is absent)

```bash
nohup setsid bash -c '<command>' > artifacts/<name>.log 2>&1 < /dev/null &
echo $! > artifacts/<name>.pid
sleep 1
ps -p "$(cat artifacts/<name>.pid)" -o pid,ppid,stat,cmd
```

- Redirect all three streams (`stdout`, `stderr`, `stdin </dev/null`) so the job does not hold the calling terminal open or block on input.
- Record the PID in a workspace artifact so cleanup is deterministic:

```bash
kill "$(cat artifacts/<name>.pid)" 2>/dev/null || true
```

- Processes spawned by setsid may still be in the same task UID; they may be killed at task cleanup. Don't expect a daemon to outlive the task. If a child process forks its own grandchildren, killing the recorded PID may not kill them; prefer tmux or a wrapper that traps exit signals (`trap 'kill 0' EXIT TERM INT`) for cleanup.
- `setsid -f` (fork) can detach; capture the real pid via `pgrep -f '<unique-marker>'` and save it.

## 4. Reader/writer polling discipline

- Poll with short bounded loops inside one call:
  `for i in $(seq 1 10); do [ -s artifacts/out.log ] && break; sleep 1; done; tail -n 50 artifacts/out.log`
- Do not busy-loop or poll with `sleep 60` in the foreground; if you need to wait longer, return to planning and check again in a later call (the supervisor's deadline is enforced regardless).
- When a listener needs to be ready before a client connects, wait for the listening socket (`ss -lnt | grep <port>` or parsing the log for a "listening" line) rather than guessing fixed sleeps.
- Capture exit status and timestamps in the log: `date -u +%FT%TZ` before/after commands.

## 5. Log capture and evidence

- Write logs under `artifacts/` using a predictable name (`artifacts/<purpose>_<timestamp>.log`) and keep them small enough to inspect: pipe through `tee` and optionally `head`/`tail` where appropriate.
- For long-running outputs, prefer appending periodic markers or a separate summary file rather than huge continuous logs.
- To register evidence from a background job: use `arona_record_evidence` with the real `arona_bash` call id that started the job and/or the workspace-relative log artifact path. The snippet is limited (~4 KiB); reference the artifact for details.
- Save pane captures (`capture-pane` output) when the important output is on screen but not redirected to a file.

## 6. Cleanup checklist

Run before finishing the task or leaving a phase:

```bash
tmux ls 2>/dev/null || true
for s in $(tmux ls -F '#{session_name}' 2>/dev/null | grep '^arona_'); do tmux kill-session -t "$s"; done
for f in artifacts/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null || true; done
ps -u "$(id -u)" -o pid,ppid,stat,cmd 2>/dev/null | head -40
ss -lnt 2>/dev/null || cat /proc/net/tcp 2>/dev/null | head
```

- Record what was killed and any leftover processes you could not terminate.
- Delete stale `.pid` files once their process is gone.
- Never kill processes that do not belong to your workspace/task.

## Failure modes

- "tmux: command not found": fall back to `nohup setsid` and use `ps`/`ss` for state.
- Process exits immediately with no output: log file shows the error; check the command's quoting inside `bash -c` and absolute/relative paths (cwd is the workspace root).
- Can't bind port: choose >= 1024 and check `ss -lnt` for conflicts; if `EADDRINUSE`, pick another port.
- Output grows huge: throttle with `head -c`, avoid logging binary dumps; keep the artifact bounded.
- Session alive but output empty: check whether the target is actually sending data (timeout too short, wrong host/port, TLS required).
- After a timeout, child processes might still exist under the old process group; check `ps` and relaunch deliberately.
