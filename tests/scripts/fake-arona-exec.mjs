#!/usr/bin/env node
/**
 * Fake `arona-exec --json` for worker-B mock-e2e tests: reads the ExecRequest JSON from stdin,
 * executes argv with bash in cwd (host env minimal, supervisor environment not inherited beyond
 * PATH-like values), enforces a simple timeout, and prints a schemaVersion=1 ExecResult JSON.
 * NOT a security boundary — tests only. A real run uses crates/arona-exec.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
let req;
try {
  req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
} catch {
  process.stdout.write(JSON.stringify({ schemaVersion: 1, requestId: "unknown", ok: false, exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: "", stderr: "bad input json", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0, error: "invalid json", errorCode: "BAD_INPUT" }));
  process.exit(0);
}
const requestId = req.requestId ?? randomUUID();
const timeoutMs = Math.max(1, Number(req.timeoutMs) || 90_000);
const maxBytes = Math.max(1, Number(req.maxOutputBytes) || 65_536);
const argv = Array.isArray(req.argv) && req.argv.length > 0 ? req.argv.map(String) : ["/bin/bash", "-lc", "true"];
const cwd = typeof req.cwd === "string" && req.cwd ? req.cwd : process.cwd();
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb", HOME: req.env?.HOME ?? cwd, TMPDIR: req.env?.TMPDIR ?? cwd };
const started = Date.now();
let stdout = "", stderr = "", stdoutBytes = 0, stderrBytes = 0;
let timedOut = false, truncatedOut = false, truncatedErr = false;
let exitCode = null, signal = null, error, errorCode;

const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
let killTimer;
const killGroup = (sig) => {
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* ignore */ } }
};
const timer = setTimeout(() => {
  timedOut = true;
  killGroup("SIGTERM");
  killTimer = setTimeout(() => killGroup("SIGKILL"), 200);
}, timeoutMs);
child.stdout.on("data", (b) => {
  stdoutBytes += b.length;
  if (stdout.length < maxBytes) {
    const room = maxBytes - stdout.length;
    stdout += b.subarray(0, room).toString("utf8");
    if (b.length > room) truncatedOut = true;
  } else truncatedOut = true;
});
child.stderr.on("data", (b) => {
  stderrBytes += b.length;
  if (stderr.length < maxBytes) {
    const room = maxBytes - stderr.length;
    stderr += b.subarray(0, room).toString("utf8");
    if (b.length > room) truncatedErr = true;
  } else truncatedErr = true;
});
const done = (code, sig, spawnErr) => {
  clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  if (spawnErr) { error = spawnErr.message; errorCode = spawnErr.code === "ENOENT" ? "EXEC_NOT_FOUND" : "SPAWN_FAILED"; exitCode = null; }
  const ok = !spawnErr && !timedOut && code === 0;
  const res = {
    schemaVersion: 1, requestId, ok, exitCode: code ?? null, signal: sig ?? null, timedOut, durationMs: Date.now() - started,
    stdout, stderr, stdoutTruncated: truncatedOut, stderrTruncated: truncatedErr, stdoutBytes, stderrBytes,
    ...(error ? { error, errorCode } : {}),
  };
  process.stdout.write(JSON.stringify(res));
  process.exit(0);
};
child.on("exit", (code, sig) => done(code, sig));
child.on("error", (e) => done(null, null, e));
