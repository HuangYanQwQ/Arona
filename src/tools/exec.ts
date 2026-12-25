/**
 * Node-side wrapper around the Rust `arona-exec` binary (docs/CONTRACTS.md §5).
 *
 * Protocol: spawn `<binary> --json`, write one JSON request to stdin, read one JSON result
 * from stdout (bounded). Diagnostics on stderr are redacted/truncated and forwarded to the
 * logger only — never to the model.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AronaConfig } from "../config.js";
import type { ExecRequest, ExecResult } from "../types.js";
import type { ExecRunner } from "../contracts.js";
import type { Logger } from "../logger.js";
import type { Redactor } from "../state/redact.js";

export const MAX_STDOUT_JSON_BYTES = 8 * 1024 * 1024;
/** Extra wall-clock allowance beyond the request timeout for binary startup/teardown. */
export const WALL_GRACE_MS = 15_000;
const DEFAULT_GRACE_MS = 2_000;
const MAX_DIAG_BYTES = 8 * 1024;

export interface ExecRunnerOptions {
  binaryPath: string;
  config: AronaConfig;
  logger: Logger;
  allowNonRootDev?: boolean;
  /** Override hard wall timeout grace (tests); defaults to config-request grace + WALL_GRACE_MS. */
  wallGraceMs?: number;
  /** Override max stdout JSON bytes (tests). */
  maxStdoutJsonBytes?: number;
}

function makeErrorResult(req: Omit<ExecRequest, "schemaVersion">, errorCode: string, error: string, extra: Partial<ExecResult> = {}): ExecResult {
  return {
    schemaVersion: 1,
    requestId: req.requestId,
    ok: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutBytes: 0,
    stderrBytes: 0,
    error,
    errorCode,
    ...extra,
  };
}

function truncateUtf8(s: string, maxBytes: number, marker = "…[truncated]"): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.byteLength <= maxBytes) return s;
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker));
  return buf.subarray(0, room).toString("utf8") + marker;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeArtifacts(raw: unknown): ExecResult["artifacts"] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<ExecResult["artifacts"]> = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const stream = item["stream"] === "stderr" ? "stderr" : item["stream"] === "stdout" ? "stdout" : undefined;
    const id = typeof item["id"] === "string" ? item["id"] : undefined;
    const path = typeof item["path"] === "string" ? item["path"] : undefined;
    if (!stream || !id || !path) continue;
    out.push({
      stream,
      id,
      path,
      bytes: typeof item["bytes"] === "number" && Number.isFinite(item["bytes"]) ? item["bytes"] : 0,
      truncated: item["truncated"] === true,
    });
  }
  return out;
}

/** Validate and coerce the binary's JSON result into a strict ExecResult. */
function parseExecResult(raw: unknown, requestId: string): ExecResult | { error: string; errorCode: string } {
  if (!isObject(raw)) return { error: "arona-exec output is not a JSON object", errorCode: "BAD_OUTPUT" };
  if (raw["schemaVersion"] !== 1) {
    return { error: `arona-exec schemaVersion mismatch (expected 1, got ${String(raw["schemaVersion"])})`, errorCode: "BAD_OUTPUT" };
  }
  if (raw["requestId"] !== requestId) {
    return { error: "arona-exec requestId mismatch", errorCode: "BAD_OUTPUT" };
  }
  const str = (k: string): string => (typeof raw[k] === "string" ? (raw[k] as string) : "");
  const numOrNull = (k: string): number | null =>
    typeof raw[k] === "number" && Number.isFinite(raw[k]) ? (raw[k] as number) : null;
  const result: ExecResult = {
    schemaVersion: 1,
    requestId,
    ok: raw["ok"] === true,
    exitCode: numOrNull("exitCode"),
    signal: typeof raw["signal"] === "string" ? (raw["signal"] as string) : null,
    timedOut: raw["timedOut"] === true,
    durationMs: typeof raw["durationMs"] === "number" && Number.isFinite(raw["durationMs"]) ? (raw["durationMs"] as number) : 0,
    stdout: str("stdout"),
    stderr: str("stderr"),
    stdoutTruncated: raw["stdoutTruncated"] === true,
    stderrTruncated: raw["stderrTruncated"] === true,
    stdoutBytes: typeof raw["stdoutBytes"] === "number" ? (raw["stdoutBytes"] as number) : 0,
    stderrBytes: typeof raw["stderrBytes"] === "number" ? (raw["stderrBytes"] as number) : 0,
  };
  if (typeof raw["stdoutArtifact"] === "string" && raw["stdoutArtifact"].length > 0) result.stdoutArtifact = raw["stdoutArtifact"];
  if (typeof raw["stderrArtifact"] === "string" && raw["stderrArtifact"].length > 0) result.stderrArtifact = raw["stderrArtifact"];
  if (typeof raw["error"] === "string" && raw["error"].length > 0) result.error = raw["error"];
  if (typeof raw["errorCode"] === "string" && raw["errorCode"].length > 0) result.errorCode = raw["errorCode"];
  const artifacts = normalizeArtifacts(raw["artifacts"]);
  if (artifacts !== undefined) result.artifacts = artifacts;
  return result;
}

/**
 * Redact every model-facing string field of an exec result. Artifact paths are root-only
 * bookkeeping fields; they are left intact for the supervisor (never sent to the model).
 */
export function redactExecResult(res: ExecResult, redactor: Redactor): ExecResult {
  const out: ExecResult = {
    ...res,
    stdout: redactor.redactString(res.stdout),
    stderr: redactor.redactString(res.stderr),
  };
  if (res.error !== undefined) out.error = redactor.redactString(res.error);
  return out;
}

function killTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  try {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      // The binary creates its own process group for the target; killing the binary (and its
      // group if it is a group leader) ensures the wall timeout still terminates the payload.
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* not a group leader */
      }
      child.kill(signal);
    }
  } catch {
    /* already gone */
  }
}

export function createExecRunner(opts: ExecRunnerOptions): ExecRunner {
  const { binaryPath, logger, allowNonRootDev } = opts;
  const maxStdout = opts.maxStdoutJsonBytes ?? MAX_STDOUT_JSON_BYTES;
  const wallGrace = opts.wallGraceMs ?? WALL_GRACE_MS;

  const execute = (
    req: Omit<ExecRequest, "schemaVersion">,
    execOpts?: { signal?: AbortSignal },
  ): Promise<ExecResult> => {
    const log = logger.child({ component: "exec", requestId: req.requestId });
    const startedAt = Date.now();

    // Privilege precondition: without root, we cannot drop to another UID.
    try {
      const euid = typeof process.geteuid === "function" ? process.geteuid() : -1;
      const allow = allowNonRootDev ?? opts.config.isolation.allowNonRootDev;
      if (euid !== 0 && euid !== -1 && !allow && req.uid !== euid) {
        const err = "root privileges required to drop to requested tool UID (set ARONA_ALLOW_NONROOT_DEV=1 for local dev)";
        log.warn("exec privilege precondition failed", { uid: req.uid, euid });
        return Promise.resolve(makeErrorResult(req, "PRIVILEGE_REQUIRED", err));
      }
    } catch {
      /* geteuid unavailable (platform) — proceed */
    }

    if (execOpts?.signal?.aborted) {
      return Promise.resolve(makeErrorResult(req, "ABORTED", "aborted before spawn"));
    }

    const fullReq: ExecRequest = { schemaVersion: 1, ...req };
    const graceMs = typeof req.graceMs === "number" && req.graceMs >= 0 ? req.graceMs : DEFAULT_GRACE_MS;
    const wallTimeoutMs = Math.max(1, req.timeoutMs) + graceMs + wallGrace;

    return new Promise<ExecResult>((resolvePromise) => {
      let settled = false;
      let stdoutBuf: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stderrChunks: Buffer[] = [];
      let wallTimer: NodeJS.Timeout | undefined;
      let child: ChildProcessWithoutNullStreams;

      const finish = (result: ExecResult): void => {
        if (settled) return;
        settled = true;
        if (wallTimer) clearTimeout(wallTimer);
        execOpts?.signal?.removeEventListener("abort", onAbort);
        // Always flush diagnostics to the logger (redacted, truncated).
        if (stderrChunks.length > 0) {
          const diag = truncateUtf8(Buffer.concat(stderrChunks).toString("utf8"), MAX_DIAG_BYTES);
          if (diag.trim().length > 0) {
            log.debug("arona-exec stderr", { stderr: diag, stdoutBytes, stderrBytes });
          }
        }
        resolvePromise(redactExecResult(result, logger.redactor));
      };

      const onAbort = (): void => {
        if (settled) return;
        log.warn("exec aborted by signal", { elapsedMs: Date.now() - startedAt });
        killTree(child, "SIGKILL");
        finish(
          makeErrorResult(req, "ABORTED", "aborted by caller", {
            signal: "SIGKILL",
            durationMs: Date.now() - startedAt,
          }),
        );
      };

      try {
        child = spawn(binaryPath, ["--json"], {
          stdio: ["pipe", "pipe", "pipe"],
          // The binary is trusted/root-owned; give it only PATH so it can be found, no secrets.
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          // Own process group so a wall-timeout kill reaches any children the binary leaves.
          detached: true,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.error("exec spawn threw", { error: msg });
        finish(makeErrorResult(req, /ENOENT/.test(msg) ? "EXEC_NOT_FOUND" : "SPAWN_FAILED", msg, { durationMs: Date.now() - startedAt }));
        return;
      }

      const handleSpawnError = (e: NodeJS.ErrnoException): void => {
        const code = e.code === "ENOENT" ? "EXEC_NOT_FOUND" : "SPAWN_FAILED";
        log.error("exec spawn failed", { errorCode: code, error: e.message });
        finish(makeErrorResult(req, code, e.message, { durationMs: Date.now() - startedAt }));
      };

      child.on("error", (e: NodeJS.ErrnoException) => {
        handleSpawnError(e);
      });

      child.stdin.on("error", () => {
        /* EPIPE when the binary exits early; handled by close/error events */
      });

      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdout) {
          // Guard against a runaway binary; kill and fail deterministically.
          log.error("arona-exec stdout exceeded JSON guard", { stdoutBytes, maxStdout });
          killTree(child, "SIGKILL");
          finish(
            makeErrorResult(req, "EXEC_OUTPUT_TOO_LARGE", `arona-exec stdout exceeded ${maxStdout} bytes`, {
              durationMs: Date.now() - startedAt,
            }),
          );
          return;
        }
        stdoutBuf.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        // Bound memory for diagnostics even under a flood.
        if (stderrBytes <= 256 * 1024) stderrChunks.push(chunk);
      });

      child.on("close", (code, sig) => {
        if (settled) return;
        const raw = Buffer.concat(stdoutBuf).toString("utf8").trim();
        if (stderrBytes > 0) {
          const diag = truncateUtf8(Buffer.concat(stderrChunks).toString("utf8"), MAX_DIAG_BYTES);
          if (diag.trim().length > 0) log.debug("arona-exec stderr", { stderr: diag, stdoutBytes, stderrBytes });
          stderrChunks = [];
        }
        if (raw.length === 0) {
          const errCode = sig ? "EXEC_SIGNALED" : "BAD_OUTPUT";
          finish(
            makeErrorResult(req, errCode, `arona-exec produced no JSON output (exit=${String(code)} signal=${String(sig)})`, {
              exitCode: code,
              signal: sig,
              durationMs: Date.now() - startedAt,
            }),
          );
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          log.error("arona-exec output is not valid JSON", { bytes: raw.length });
          finish(makeErrorResult(req, "BAD_OUTPUT", "arona-exec output is not valid JSON", { exitCode: code, signal: sig, durationMs: Date.now() - startedAt }));
          return;
        }
        const parsed = parseExecResult(parsedJson, req.requestId);
        if ("errorCode" in parsed && typeof (parsed as { error?: unknown }).error === "string" && !("ok" in parsed)) {
          finish(makeErrorResult(req, parsed.errorCode as string, (parsed as { error: string }).error, { exitCode: code, signal: sig, durationMs: Date.now() - startedAt }));
          return;
        }
        const result = parsed as ExecResult;
        // Ensure the process really exited; if the binary lied about ok while we saw a signal or timeout, keep fields.
        finish(result);
      });

      // Handle immediate async spawn failure (ENOENT) via the 'error' event above.
      wallTimer = setTimeout(() => {
        if (settled) return;
        log.error("arona-exec wall timeout; killing", { wallTimeoutMs });
        killTree(child, "SIGKILL");
        finish(
          makeErrorResult(req, "EXEC_TIMEOUT", `arona-exec wall timeout after ${wallTimeoutMs}ms`, {
            timedOut: true,
            signal: "SIGKILL",
            durationMs: Date.now() - startedAt,
          }),
        );
      }, wallTimeoutMs);
      wallTimer.unref?.();

      if (execOpts?.signal) {
        if (execOpts.signal.aborted) {
          onAbort();
          return;
        }
        execOpts.signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        child.stdin.write(JSON.stringify(fullReq) + "\n");
        child.stdin.end();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.error("failed writing exec request to stdin", { error: msg });
        killTree(child, "SIGKILL");
        finish(makeErrorResult(req, "SPAWN_FAILED", msg, { durationMs: Date.now() - startedAt }));
      }
    });
  };

  return { execute };
}
