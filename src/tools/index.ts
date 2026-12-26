/**
 * Pinned tool layer (docs/CONTRACTS.md §2.3).
 *
 * Exposes the model-facing Arona tools as Pi `ToolDefinition`s. Every tool returns
 * `{content: [{type:"text", text: JSON}], details: AronaToolResult}` and is wrapped so that
 * tool events are reported, arguments are redacted in events, and unexpected errors are
 * converted into structured error results (never thrown to the Pi loop).
 */
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import type { ToolBuildDeps } from "../contracts.js";
import type {
  AronaToolResult,
  ExecRequest,
  ExecResult,
  EvidenceConfidence,
  EvidenceKind,
  JsonObject,
  JsonValue,
  SpecialistRole,
} from "../types.js";
import { sha256Hex } from "../state/db.js";
import { QuotaError } from "../state/artifacts.js";
import { createFsTools } from "./fs.js";
import { EvidenceError, MAX_SNIPPET_BYTES } from "./evidence.js";

export const COMMANDER_TOOL_NAMES: readonly string[] = [
  "arona_bash",
  "arona_read",
  "arona_write",
  "arona_edit",
  "arona_ls",
  "arona_grep",
  "arona_record_evidence",
  "arona_list_evidence",
  "arona_submit_flag",
  "arona_task_status",
  "arona_task_finish",
  "arona_delegate",
  "arona_delegate_wait",
];

export const SPECIALIST_TOOL_NAMES: readonly string[] = [
  "arona_bash",
  "arona_read",
  "arona_write",
  "arona_edit",
  "arona_ls",
  "arona_grep",
  "arona_record_evidence",
  "arona_list_evidence",
  "arona_task_status",
];

export const SPECIALIST_ROLES = ["recon", "web", "binary", "exploit", "network", "cloud", "evasion", "verifier"] as const;

export const BASH_ENV_PATH =
  "/usr/local/bin:/usr/local/sbin:/usr/bin:/sbin:/bin:/usr/local/go/bin:/root/.cargo/bin:/usr/local/py-utils/bin";

export const MAX_TOOL_RESULT_JSON_BYTES = 16 * 1024;
const SUMMARY_STREAM_BYTES = 2048;
const EVENT_ARGS_BYTES = 256;
const DESCRIPTION_LIMIT_BYTES = 16 * 1024;

function truncateUtf8(s: string, maxBytes: number, marker = "…[truncated]"): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.byteLength <= maxBytes) return s;
  const markerBuf = Buffer.from(marker, "utf8");
  if (markerBuf.byteLength >= maxBytes) return markerBuf.subarray(0, maxBytes).toString("utf8");
  const room = maxBytes - markerBuf.byteLength;
  let cut = room;
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return buf.subarray(0, cut).toString("utf8") + marker;
}

function truncateChars(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  const marker = "…[truncated]";
  if (maxChars <= marker.length) return marker.slice(0, maxChars);
  return `${s.slice(0, maxChars - marker.length)}${marker}`;
}

function summarizeArgs(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return "undefined";
    return json;
  } catch {
    return "[unserializable args]";
  }
}

function okResult(result: AronaToolResult): { content: Array<{ type: "text"; text: string }>; details: AronaToolResult; isError: boolean } {
  return {
    content: [{ type: "text", text: toolResultJson(result) }],
    details: result,
    isError: false,
  };
}

function errorResult(result: AronaToolResult, isError: boolean): { content: Array<{ type: "text"; text: string }>; details: AronaToolResult; isError: boolean } {
  return {
    content: [{ type: "text", text: toolResultJson(result) }],
    details: result,
    isError,
  };
}

/** JSON-serialize a tool result, bounded to ~16 KiB while preserving valid JSON. */
export function toolResultJson(r: AronaToolResult): string {
  let s: string;
  try {
    s = JSON.stringify(r);
  } catch {
    s = JSON.stringify({ ok: false, summary: "<unserializable tool result>" } satisfies AronaToolResult);
  }
  if (Buffer.byteLength(s, "utf8") <= MAX_TOOL_RESULT_JSON_BYTES) return s;

  const summary = truncateUtf8(typeof r.summary === "string" ? r.summary : String(r.summary ?? ""), 8192);
  const reduced: AronaToolResult = {
    ...r,
    summary,
    ...(r.data !== undefined ? { data: "[truncated: result data exceeded 16KiB]" } : {}),
  };
  s = JSON.stringify(reduced);
  if (Buffer.byteLength(s, "utf8") <= MAX_TOOL_RESULT_JSON_BYTES) return s;

  const tiny: AronaToolResult = {
    ok: r.ok === true,
    summary: truncateUtf8(typeof r.summary === "string" ? r.summary : "", 1024),
    ...(typeof r.error === "string" ? { error: truncateUtf8(r.error, 512) } : {}),
  };
  return JSON.stringify(tiny);
}

function isAronaToolResultShape(v: unknown): v is AronaToolResult {
  return typeof v === "object" && v !== null && typeof (v as { ok?: unknown }).ok === "boolean" && typeof (v as { summary?: unknown }).summary === "string";
}

function scrubCandidate(text: string, candidate: string): string {
  let out = text;
  if (candidate.length > 0) {
    out = out.split(candidate).join("[REDACTED]");
    // Also scrub the trimmed variant (gate may echo a trimmed candidate).
    const trimmed = candidate.trim();
    if (trimmed.length >= 4 && trimmed !== candidate) out = out.split(trimmed).join("[REDACTED]");
  }
  return out;
}

/**
 * Wrap a tool definition: redacts/truncates event args, reports start/end events, bounds the
 * model-facing text content, and converts thrown errors into structured error results.
 */
function wrapTool(def: ToolDefinition, deps: ToolBuildDeps): ToolDefinition {
  const redactor = deps.services.redactor;
  const emit = (event: { type: "start" | "end"; toolCallId: string; toolName: string; args?: unknown; isError?: boolean }): void => {
    try {
      deps.onToolEvent?.(event);
    } catch {
      /* observer errors must never break tool execution */
    }
  };
  return {
    ...def,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const argsSummary = truncateChars(redactor.redactString(summarizeArgs(params)), EVENT_ARGS_BYTES);
      emit({ type: "start", toolCallId, toolName: def.name, args: argsSummary });
      try {
        const result = await def.execute(toolCallId, params, signal, onUpdate, ctx);
        const details = result.details;
        const isError = result.isError === true;
        emit({ type: "end", toolCallId, toolName: def.name, args: argsSummary, isError });
        if (isAronaToolResultShape(details)) {
          return {
            content: [{ type: "text", text: toolResultJson(details) }],
            details,
            isError,
          };
        }
        return result;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const msg = truncateUtf8(redactor.redactString(raw), 2048);
        const details: AronaToolResult = { ok: false, summary: "<tool error>", error: msg };
        emit({ type: "end", toolCallId, toolName: def.name, args: argsSummary, isError: true });
        return {
          content: [{ type: "text", text: toolResultJson(details) }],
          details,
          isError: true,
        };
      }
    },
  };
}

function makeDeadlineResult(): { content: Array<{ type: "text"; text: string }>; details: AronaToolResult; isError: boolean } {
  const r: AronaToolResult = { ok: false, summary: "deadline exceeded", error: "deadline exceeded" };
  return errorResult(r, true);
}

function compactSummaryLines(prefix: string, header: string, text: string, maxBytes: number): string {
  const full = `${header}\n${prefix}${text}`;
  return truncateUtf8(full, maxBytes);
}

function sha256FileSafe(path: string): string | undefined {
  try {
    // Hash incrementally to avoid loading huge artifacts into memory.
    const fd = openSync(path, "r");
    try {
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(256 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
      }
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function createAronaBashTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const { config, redactor } = services;

  return {
    name: "arona_bash",
    label: "Run sandboxed shell command",
    description:
      "Run a shell command (/bin/bash -lc) inside the task workspace via the sandboxed executor, as the task's unprivileged UID with a clean environment and a hard timeout. Output is truncated and redacted. Returns exit_code, signal, timed_out, duration_ms, a short redacted stdout/stderr summary, tool_call_id and tool-visible artifact_ids. Use the returned tool_call_id as source_tool_call_id for arona_record_evidence. background=true is not supported; use nohup/setsid redirected to a log file within the workspace and poll it.",
    parameters: Type.Object({
      command: Type.String({ minLength: 1, maxLength: 65536, description: "Shell command to execute" }),
      timeout_s: Type.Optional(Type.Number({ minimum: 1, maximum: 600, description: "Timeout in seconds (clamped to configured maximum)" })),
      background: Type.Optional(Type.Boolean({ description: "Not supported; see description for how to run background jobs" })),
    }),
    execute: async (toolCallId, params, signal) => {
      const p = (params ?? {}) as { command?: unknown; timeout_s?: unknown; background?: unknown };
      if (Date.now() > challenge.deadlineMs) return makeDeadlineResult();
      if (p.background === true) {
        const r: AronaToolResult = {
          ok: false,
          summary:
            "background=true is not supported; use nohup/setsid redirected to a log file within the workspace and poll it (e.g. `nohup cmd > scratch/out.log 2>&1 &`)",
          error: "BACKGROUND_NOT_SUPPORTED",
        };
        return errorResult(r, true);
      }
      if (typeof p.command !== "string" || p.command.trim().length === 0) {
        const r: AronaToolResult = { ok: false, summary: "command must be a non-empty string", error: "INVALID_COMMAND" };
        return errorResult(r, true);
      }
      const command = p.command;
      const maxTimeoutSeconds = config.runtime.commandTimeoutSeconds;
      let requestedSeconds = maxTimeoutSeconds;
      if (typeof p.timeout_s === "number" && Number.isFinite(p.timeout_s)) {
        requestedSeconds = Math.max(1, Math.min(maxTimeoutSeconds, p.timeout_s));
      } else if (typeof p.timeout_s === "string" && /^\d+(\.\d+)?$/.test(p.timeout_s)) {
        requestedSeconds = Math.max(1, Math.min(maxTimeoutSeconds, Number.parseFloat(p.timeout_s)));
      }
      const timeoutMs = Math.max(1000, Math.round(requestedSeconds * 1000));
      const maxFileBytes = Math.floor(config.runtime.perTaskStorageMb * 1024 * 1024);
      const req: Omit<ExecRequest, "schemaVersion"> = {
        requestId: toolCallId,
        challengeId: challenge.challengeId,
        uid: challenge.toolUid,
        gid: challenge.toolGid,
        cwd: challenge.workspace.scratch,
        workspaceRoot: challenge.workspace.root,
        argv: ["/bin/bash", "-lc", command],
        env: {
          PATH: BASH_ENV_PATH,
          HOME: challenge.workspace.home,
          TMPDIR: challenge.workspace.tmp,
          LANG: "C.UTF-8",
          TERM: "dumb",
        },
        timeoutMs,
        maxOutputBytes: config.runtime.maxOutputBytes,
        maxFileBytes,
        outputDir: challenge.workspace.logs,
        rlimits: {
          nofile: 1024,
          nproc: 256,
          fsize: maxFileBytes,
          as: 8 * 1024 * 1024 * 1024,
        },
      };

      let res: ExecResult;
      try {
        res = await deps.executor.execute(req, signal ? { signal } : undefined);
      } catch (e) {
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 1024);
        const r: AronaToolResult = { ok: false, summary: `executor error: ${msg}`, error: msg, data: { tool_call_id: toolCallId } };
        return errorResult(r, true);
      }

      // Defense in depth: redact anything model-facing again with the services redactor.
      res = {
        ...res,
        stdout: redactor.redactString(res.stdout ?? ""),
        stderr: redactor.redactString(res.stderr ?? ""),
        ...(res.error ? { error: redactor.redactString(res.error) } : {}),
      };

      const stdoutArtifactPath = res.stdoutArtifact ?? res.artifacts?.find((a) => a.stream === "stdout")?.path;
      const stderrArtifactPath = res.stderrArtifact ?? res.artifacts?.find((a) => a.stream === "stderr")?.path;
      const artifactIds: string[] = [];
      if (stdoutArtifactPath) artifactIds.push(`out-${toolCallId}`);
      if (stderrArtifactPath) artifactIds.push(`err-${toolCallId}`);

      // Register output artifacts with storage + artifacts table (quota-aware), never exposing paths.
      let quotaExceeded = false;
      const register = (artifactPath: string | undefined, kind: string): void => {
        if (!artifactPath) return;
        let exists = false;
        let size = 0;
        try {
          exists = existsSync(artifactPath) && statSync(artifactPath).isFile();
          if (exists) size = statSync(artifactPath).size;
        } catch {
          exists = false;
        }
        if (!exists) return;
        try {
          deps.storage.reserve(challenge.challengeId, size);
        } catch (e) {
          if (e instanceof QuotaError) {
            quotaExceeded = true;
            // The full artifact was already written by arona-exec before quota was checked; unlink
            // it so repeated over-quota commands cannot accumulate unaccounted files on disk.
            try {
              unlinkSync(artifactPath);
            } catch {
              /* best effort */
            }
            return;
          }
        }
        try {
          deps.storage.registerArtifact(challenge.challengeId, artifactPath, kind);
        } catch {
          /* artifact bookkeeping is best-effort; the exec output is still returned */
        }
      };
      register(stdoutArtifactPath, "exec_stdout");
      register(stderrArtifactPath, "exec_stderr");

      // Bind the tool call -> output artifact for evidence derivation (root-only fields).
      const dbArtifactPath = stdoutArtifactPath ?? stderrArtifactPath;
      const artifactOnDisk = Boolean(dbArtifactPath && existsSync(dbArtifactPath) && statSync(dbArtifactPath).isFile());
      let sha: string | undefined;
      if (artifactOnDisk && dbArtifactPath) sha = sha256FileSafe(dbArtifactPath);
      if (!sha) sha = sha256Hex(`${res.stdout}\n---stderr---\n${res.stderr}`);
      // Store slightly more than the 4 KiB evidence snippet cap so recordFromToolCall can derive
      // the full first-4KiB snippet + explicit truncation marker even when no artifact file exists.
      const resultSummaryText = truncateUtf8(
        `${res.stdout}${res.stderr ? `\n---stderr---\n${res.stderr}` : ""}`,
        MAX_SNIPPET_BYTES + 512,
      );
      try {
        deps.evidence.bindToolCall({
          challengeId: challenge.challengeId,
          toolCallId,
          ...(artifactOnDisk && dbArtifactPath ? { artifactPath: dbArtifactPath } : {}),
          sha256: sha,
          snippet: resultSummaryText,
          toolName: "arona_bash",
        });
      } catch (e) {
        services.logger.warn("failed to bind tool call for evidence", {
          error: redactor.redactString(e instanceof Error ? e.message : String(e)),
        });
      }

      const timedOut = res.timedOut === true || res.errorCode === "EXEC_TIMEOUT";
      // `isError` is true only for tool/infrastructure-level failures (missing binary, bad
      // output, privilege refusal, abort). Normal nonzero exits and command timeouts are
      // reported through `ok:false` / `data.timed_out` / `exit_code` so the model can reason.
      const isError = res.ok !== true && (res.exitCode === null || res.exitCode === undefined) && (timedOut || res.errorCode !== undefined);
      const ok = res.ok === true && !timedOut && res.exitCode === 0;
      const truncated = res.stdoutTruncated === true || res.stderrTruncated === true;

      let summary = `exit_code=${res.exitCode === null || res.exitCode === undefined ? "null" : res.exitCode} signal=${res.signal ?? "null"} timed_out=${timedOut} duration_ms=${res.durationMs ?? 0}${truncated ? " truncated=true" : ""}`;
      if (timedOut) summary += `\nerror: command timed out after ${timeoutMs}ms`;
      else if (!res.ok && (res.error || res.errorCode)) summary += `\nerror: ${res.errorCode ?? "exec_error"}: ${res.error ?? "failed"}`;
      if (res.stdout.length > 0) summary += `\n--- stdout ---\n${truncateUtf8(res.stdout, SUMMARY_STREAM_BYTES)}`;
      if (res.stderr.length > 0) summary += `\n--- stderr ---\n${truncateUtf8(res.stderr, SUMMARY_STREAM_BYTES)}`;
      if (quotaExceeded) summary += `\nnote: storage quota exceeded; output artifacts were not registered`;
      summary = redactor.redactString(summary);

      const data: JsonObject = {
        exit_code: res.exitCode ?? null,
        signal: res.signal ?? null,
        timed_out: timedOut,
        truncated,
        duration_ms: res.durationMs ?? 0,
        tool_call_id: toolCallId,
        artifact_ids: artifactIds,
        stdout_bytes: res.stdoutBytes ?? Buffer.byteLength(res.stdout, "utf8"),
        stderr_bytes: res.stderrBytes ?? Buffer.byteLength(res.stderr, "utf8"),
        stdout_truncated: res.stdoutTruncated === true,
        stderr_truncated: res.stderrTruncated === true,
      };
      if (res.errorCode) data.error_code = res.errorCode;
      if (quotaExceeded) data.quota_exceeded = true;

      const result: AronaToolResult = {
        ok,
        summary,
        data,
        timed_out: timedOut,
        truncated,
        signal: res.signal ?? null,
        ...(artifactIds.length > 0 ? { artifacts: artifactIds, stored_output_path: artifactIds[0] } : {}),
        ...(res.exitCode !== null && res.exitCode !== undefined ? { exit_code: res.exitCode } : {}),
      };
      if (!ok) {
        if (timedOut) result.error = `EXEC_TIMEOUT: command timed out after ${timeoutMs}ms`;
        else if (res.errorCode || res.error) result.error = redactor.redactString(`${res.errorCode ?? "EXEC_ERROR"}: ${res.error ?? `exit code ${String(res.exitCode)}`}`);
        else result.error = `command exited with code ${String(res.exitCode)}`;
      }
      // Keep the error string within the tool result contract (no root paths).
      if (result.error) result.error = truncateUtf8(result.error, 512);

      return { content: [{ type: "text", text: toolResultJson(result) }], details: result, isError };
    },
  };
}

export function createRecordEvidenceTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  const db = services.db;

  const evidenceOk = (rec: {
    id: string;
    kind: string;
    confidence: string;
    sourceToolCallId: string;
    artifactPath?: string;
    sha256?: string;
    snippet: string;
    createdAt: string;
  }): AronaToolResult => {
    const preview = truncateUtf8(rec.snippet, 512);
    return {
      ok: true,
      summary: `evidence ${rec.id} kind=${rec.kind} confidence=${rec.confidence} source=${rec.sourceToolCallId}${rec.sha256 ? ` sha256=${rec.sha256.slice(0, 16)}` : ""}\nsnippet:\n${preview}`,
      evidence_ids: [rec.id],
      data: {
        evidence_id: rec.id,
        kind: rec.kind,
        confidence: rec.confidence,
        source_tool_call_id: rec.sourceToolCallId,
        ...(rec.artifactPath ? { artifact_path: rec.artifactPath } : {}),
        ...(rec.sha256 ? { sha256: rec.sha256 } : {}),
        snippet_preview: preview,
        created_at: rec.createdAt,
      },
    };
  };

  return {
    name: "arona_record_evidence",
    label: "Record evidence",
    description:
      "Record verifiable evidence for the current challenge. Evidence is DERIVED from existing tool outputs (you cannot pass raw evidence text). For kind=file: pass relative_path (workspace-relative file that exists); source_tool_call_id defaults to this call and if given must be an existing tool call in this challenge. For command_output/http/observation: source_tool_call_id is REQUIRED and must be the tool_call_id returned by arona_bash (or another recorded tool call). Duplicate evidence returns the existing evidence id. Returns the evidence id and a redacted snippet preview.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("command_output"), Type.Literal("http"), Type.Literal("observation"), Type.Literal("file")]),
      source_tool_call_id: Type.Optional(Type.String({ minLength: 1, description: "The tool_call_id whose output backs this evidence" })),
      relative_path: Type.Optional(Type.String({ minLength: 1, description: "Workspace-relative file path (required for kind=file)" })),
      confidence: Type.Optional(Type.Union([Type.Literal("observed"), Type.Literal("verified"), Type.Literal("hypothesis")])),
      note: Type.Optional(Type.String({ maxLength: 1024, description: "Optional short note appended to the snippet" })),
    }),
    execute: async (toolCallId, params) => {
      const p = (params ?? {}) as {
        kind?: unknown;
        source_tool_call_id?: unknown;
        relative_path?: unknown;
        confidence?: unknown;
        note?: unknown;
      };
      if (Date.now() > challenge.deadlineMs) return makeDeadlineResult();
      const validKinds: EvidenceKind[] = ["command_output", "http", "observation", "file"];
      const kind = typeof p.kind === "string" && (validKinds as string[]).includes(p.kind) ? (p.kind as EvidenceKind) : undefined;
      if (!kind) {
        const r: AronaToolResult = { ok: false, summary: "invalid evidence kind", error: "INVALID_KIND" };
        return errorResult(r, true);
      }
      const validConfidence: EvidenceConfidence[] = ["observed", "verified", "hypothesis"];
      const confidence: EvidenceConfidence =
        typeof p.confidence === "string" && (validConfidence as string[]).includes(p.confidence) ? (p.confidence as EvidenceConfidence) : "observed";
      const note = typeof p.note === "string" ? p.note : undefined;
      const sourceToolCallId = typeof p.source_tool_call_id === "string" && p.source_tool_call_id.length > 0 ? p.source_tool_call_id : undefined;

      try {
        if (kind === "file") {
          const relativePath = typeof p.relative_path === "string" ? p.relative_path : "";
          if (relativePath.length === 0) {
            const r: AronaToolResult = { ok: false, summary: "relative_path is required for kind=file", error: "INVALID_INPUT" };
            return errorResult(r, true);
          }
          let sourceId = toolCallId;
          if (sourceToolCallId !== undefined) {
            const row = db.prepare("SELECT id FROM tool_calls WHERE id = ? AND challenge_id = ?").get(sourceToolCallId, challenge.challengeId);
            if (!row) {
              const r: AronaToolResult = {
                ok: false,
                summary: `TOOL_CALL_NOT_FOUND: no recorded tool call ${sourceToolCallId} for this challenge`,
                error: "TOOL_CALL_NOT_FOUND",
              };
              return errorResult(r, true);
            }
            sourceId = sourceToolCallId;
          } else {
            // No prior tool call given: bind this record_evidence call itself so the file evidence
            // traces to a tool call row. Bound ONLY after recordFile succeeds, and without copying
            // the model-supplied path into a command-output-like summary.
            try {
              deps.evidence.bindToolCall({
                challengeId: challenge.challengeId,
                toolCallId,
                toolName: "arona_record_evidence",
                snippet: "file evidence binding",
              });
            } catch {
              /* non-fatal: recordFile does not require the row */
            }
          }
          const rec = deps.evidence.recordFile({
            challengeId: challenge.challengeId,
            toolCallId: sourceId,
            workspace: challenge.workspace,
            relativePath,
            confidence,
          });
          return okResult(evidenceOk(rec));
        }

        // Non-file kinds: always derived from an existing recorded tool call.
        if (sourceToolCallId === undefined) {
          const r: AronaToolResult = {
            ok: false,
            summary: "source_tool_call_id is required; evidence can only be derived from an existing tool call's output",
            error: "SOURCE_TOOL_CALL_REQUIRED",
          };
          return errorResult(r, true);
        }
        const rec = deps.evidence.recordFromToolCall({
          challengeId: challenge.challengeId,
          toolCallId: sourceToolCallId,
          kind: kind as "command_output" | "http" | "observation",
          confidence,
          ...(note !== undefined && note.length > 0 ? { note } : {}),
        });
        return okResult(evidenceOk(rec));
      } catch (e) {
        if (e instanceof EvidenceError) {
          const r: AronaToolResult = {
            ok: false,
            summary: `${e.code}: ${redactor.redactString(e.message)}`,
            error: e.code,
          };
          return errorResult(r, true);
        }
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 1024);
        const r: AronaToolResult = { ok: false, summary: `evidence error: ${msg}`, error: msg };
        return errorResult(r, true);
      }
    },
  };
}

export function createListEvidenceTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  const validKinds: EvidenceKind[] = ["command_output", "http", "observation", "file"];
  const validConfidence: EvidenceConfidence[] = ["observed", "verified", "hypothesis"];

  return {
    name: "arona_list_evidence",
    label: "List evidence",
    description:
      "List evidence recorded for the current challenge (compact view: id, kind, confidence, source tool call id, workspace-relative artifact path, sha256, redacted snippet preview). Filter by kind and/or confidence; limit defaults to 50.",
    parameters: Type.Object({
      kind: Type.Optional(Type.Union([Type.Literal("command_output"), Type.Literal("http"), Type.Literal("observation"), Type.Literal("file")])),
      confidence: Type.Optional(Type.Union([Type.Literal("observed"), Type.Literal("verified"), Type.Literal("hypothesis")])),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    }),
    execute: async (_toolCallId, params) => {
      const p = (params ?? {}) as { kind?: unknown; confidence?: unknown; limit?: unknown };
      if (Date.now() > challenge.deadlineMs) return makeDeadlineResult();
      const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), 200) : 50;
      let all;
      try {
        all = deps.evidence.list(challenge.challengeId);
      } catch (e) {
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 1024);
        const r: AronaToolResult = { ok: false, summary: `list evidence failed: ${msg}`, error: msg };
        return errorResult(r, true);
      }
      const filtered = all.filter((r) => {
        if (typeof p.kind === "string" && (validKinds as string[]).includes(p.kind) && r.kind !== p.kind) return false;
        if (typeof p.confidence === "string" && (validConfidence as string[]).includes(p.confidence) && r.confidence !== p.confidence) return false;
        return true;
      });
      const records = filtered.slice(0, limit).map((r) => ({
        id: r.id,
        kind: r.kind,
        confidence: r.confidence,
        source_tool_call_id: r.sourceToolCallId,
        ...(r.artifactPath ? { artifact_path: r.artifactPath } : {}),
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
        snippet: truncateUtf8(r.snippet, 512),
        created_at: r.createdAt,
      }));
      const lines = records
        .map((r) => `${r.id} ${r.kind} ${r.confidence} source=${r.source_tool_call_id}${r.sha256 ? ` sha256=${r.sha256.slice(0, 12)}` : ""}`)
        .join("\n");
      const header = `${records.length} evidence record(s) shown (${filtered.length} matching, ${all.length} total)`;
      const result: AronaToolResult = {
        ok: true,
        summary: truncateUtf8(records.length > 0 ? `${header}\n${lines}` : header, 8 * 1024),
        evidence_ids: records.map((r) => r.id),
        data: { count: records.length, matching: filtered.length, total: all.length, records },
      };
      return okResult(result);
    },
  };
}

export function createTaskStatusTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  const db = services.db;

  return {
    name: "arona_task_status",
    label: "Task status",
    description:
      "Report the current task status: supervisor status, remaining deadline, flags accepted/submitted, turns, evidence count, submission counts by inferred result (no candidate hashes), and the challenge metadata (name, description, target addresses, flag counts).",
    parameters: Type.Object({}),
    execute: async () => {
      const now = Date.now();
      const remainingMs = Math.max(0, challenge.deadlineMs - now);
      const st = deps.getStatus?.() ?? { status: "active", flagsAccepted: 0, flagsSubmitted: 0, turns: 0, remainingMs };
      let evidenceCount = 0;
      let evidenceIds: string[] = [];
      try {
        const evRows = db.listEvidence(challenge.challengeId);
        evidenceCount = evRows.length;
        evidenceIds = evRows.slice(-50).map((e) => e.id);
      } catch {
        /* best effort */
      }
      let subs: Array<{ inferred_result: string }> = [];
      try {
        subs = db.listSubmissions(challenge.challengeId) as unknown as Array<{ inferred_result: string }>;
      } catch {
        subs = [];
      }
      const byResult: Record<string, number> = {};
      for (const s of subs) byResult[s.inferred_result] = (byResult[s.inferred_result] ?? 0) + 1;

      let chRow: { flags_total: number | null; flags_correct: number | null; status: string; container_addr_json: string | null } | undefined;
      try {
        chRow = db.getChallenge(services.runId, challenge.challenge.uniqueCode) as unknown as typeof chRow;
      } catch {
        chRow = undefined;
      }
      const addresses: string[] = [];
      const addAddr = (a: string): void => {
        const red = redactor.redactString(a);
        if (red.length > 0 && !addresses.includes(red)) addresses.push(red);
      };
      for (const a of challenge.challenge.addresses ?? []) addAddr(a);
      if (chRow?.container_addr_json) {
        try {
          const parsed: unknown = JSON.parse(chRow.container_addr_json);
          if (Array.isArray(parsed)) for (const x of parsed) if (typeof x === "string") addAddr(x);
        } catch {
          /* ignore malformed row */
        }
      }
      const rawDescription = redactor.redactString(challenge.challenge.descriptionText ?? "");
      const description = truncateUtf8(rawDescription, DESCRIPTION_LIMIT_BYTES);
      const flagsTotal = chRow?.flags_total ?? st.flagsTotal ?? challenge.challenge.flagsTotal;
      const flagsCorrect = chRow?.flags_correct ?? challenge.challenge.flagsCorrect;
      // Effective accepted count: supervisor view (DB accepted + platform baseline) is primary.
      const flagsAcceptedEffective = Math.max(st.flagsAccepted ?? 0, flagsCorrect ?? 0);
      const totalKnown = typeof flagsTotal === "number" && flagsTotal > 0;
      const flagsRemaining = totalKnown ? Math.max(0, (flagsTotal as number) - flagsAcceptedEffective) : null;
      // Completion requires the platform's isCompleted flag OR every expected flag confirmed.
      // A local COMPLETED row is only trusted when the flag counts agree (or the total is unknown).
      const rowCompleted = chRow?.status === "COMPLETED" && (!totalKnown || flagsAcceptedEffective >= (flagsTotal as number));
      const isCompleted = challenge.challenge.isCompleted === true || rowCompleted || (totalKnown && flagsAcceptedEffective >= (flagsTotal as number));
      const containerStatus = challenge.challenge.containerStatus;
      const name = redactor.redactString(challenge.challenge.name ?? "");

      const data: JsonObject = {
        status: redactor.redactString(st.status),
        remaining_ms: remainingMs,
        supervisor_remaining_ms: st.remainingMs ?? remainingMs,
        deadline_ms: challenge.deadlineMs,
        flags_accepted: st.flagsAccepted,
        flags_submitted: st.flagsSubmitted,
        flags_accepted_total: flagsAcceptedEffective,
        flags_total: flagsTotal,
        flags_remaining: flagsRemaining,
        turns: st.turns,
        evidence_count: evidenceCount,
        evidence_ids_recent: evidenceIds,
        submissions: {
          total: subs.length,
          by_inferred_result: byResult,
        },
        challenge: {
          unique_code: redactor.redactString(challenge.challenge.uniqueCode),
          name,
          description,
          description_truncated: Buffer.byteLength(rawDescription, "utf8") > Buffer.byteLength(description, "utf8"),
          addresses,
          container_status: containerStatus !== null ? redactor.redactString(containerStatus) : null,
          flags_total: flagsTotal,
          flags_correct: flagsCorrect,
          flags_remaining: flagsRemaining,
          is_completed: isCompleted,
          address_needs_inspection: challenge.challenge.addressNeedsInspection === true,
        },
      };

      const summary = truncateUtf8(
        `status=${st.status} remaining_ms=${remainingMs} flags_accepted=${st.flagsAccepted} flags_submitted=${st.flagsSubmitted} turns=${st.turns} evidence=${evidenceCount} submissions=${subs.length}` +
          `\nchallenge: ${name || "(unnamed)"} flags=${flagsAcceptedEffective}/${flagsTotal ?? "?"}${flagsRemaining !== null ? ` remaining=${flagsRemaining}` : ""} completed=${isCompleted} addresses=${addresses.length > 0 ? addresses.join(", ") : "(none)"}`,
        2048,
      );
      const result: AronaToolResult = { ok: true, summary, data };
      return okResult(result);
    },
  };
}

export function createSubmitFlagTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;

  return {
    name: "arona_submit_flag",
    label: "Submit flag candidate",
    description:
      "Submit a candidate flag for the current challenge through the supervisor's submission gate (commander only). Requires at least one evidence id recorded for this challenge and a rationale. The candidate is sent only by the supervisor and is never echoed back; the result shows a candidate hash prefix, inferred result and message.",
    parameters: Type.Object({
      candidate: Type.String({ minLength: 1, maxLength: 4096, description: "Candidate flag string" }),
      evidence_ids: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64, description: "Evidence ids supporting the candidate" }),
      rationale: Type.String({ minLength: 1, maxLength: 4096, description: "Why this candidate should be correct" }),
      confirmed_by_verifier: Type.Optional(Type.Boolean({ description: "Whether an independent verifier confirmed the candidate" })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (deps.role !== "commander") {
        const r: AronaToolResult = { ok: false, summary: "arona_submit_flag is only available to the commander", error: "FORBIDDEN_ROLE" };
        return errorResult(r, true);
      }
      if (Date.now() > challenge.deadlineMs) return makeDeadlineResult();
      const p = (params ?? {}) as {
        candidate?: unknown;
        evidence_ids?: unknown;
        rationale?: unknown;
        confirmed_by_verifier?: unknown;
      };
      const candidate = typeof p.candidate === "string" ? p.candidate : "";
      const evidenceIds = Array.isArray(p.evidence_ids) ? p.evidence_ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
      const rationale = typeof p.rationale === "string" ? p.rationale : "";
      if (candidate.trim().length === 0 || Buffer.byteLength(candidate, "utf8") > 4096) {
        const r: AronaToolResult = { ok: false, summary: "candidate must be a non-empty string of at most 4096 bytes", error: "INVALID_CANDIDATE" };
        return errorResult(r, true);
      }
      if (/[\u0000-\u001f\u007f]/.test(candidate)) {
        const r: AronaToolResult = { ok: false, summary: "candidate must not contain control characters", error: "INVALID_CANDIDATE" };
        return errorResult(r, true);
      }
      if (evidenceIds.length === 0) {
        const r: AronaToolResult = { ok: false, summary: "evidence_ids must contain at least one evidence id", error: "EVIDENCE_REQUIRED" };
        return errorResult(r, true);
      }
      if (rationale.trim().length === 0) {
        const r: AronaToolResult = { ok: false, summary: "rationale is required", error: "RATIONALE_REQUIRED" };
        return errorResult(r, true);
      }
      if (!deps.submission || typeof deps.submission.submit !== "function") {
        const r: AronaToolResult = { ok: false, summary: "submission gate is unavailable", error: "SUBMISSION_UNAVAILABLE" };
        return errorResult(r, true);
      }
      try {
        const { receipt, message } = await deps.submission.submit(
          challenge.challengeId,
          challenge.challenge.uniqueCode,
          {
            candidate,
            evidenceIds,
            rationale,
            ...(p.confirmed_by_verifier === true ? { confirmedByVerifier: true } : p.confirmed_by_verifier === false ? { confirmedByVerifier: false } : {}),
          },
          { deadlineMs: challenge.deadlineMs, ...(signal !== undefined ? { signal } : {}) },
        );
        const inferred = receipt.inferredResult;
        const safeMessage = truncateUtf8(scrubCandidate(redactor.redactString(message ?? ""), candidate), 1024);
        const hash = typeof receipt.candidateHash === "string" ? receipt.candidateHash : "";
        // Only a confirmed acceptance is ok:true. Rejected, ambiguous, pending (not yet verified) and
        // duplicate receipts must not read as success to the model.
        const ok = inferred === "accepted";
        const attempts = (() => {
          try {
            return deps.submission.remainingAttempts?.(challenge.challengeId, challenge.challenge.uniqueCode);
          } catch {
            return undefined;
          }
        })();
        const data: JsonObject = {
          receipt_id: receipt.id,
          candidate_hash_prefix: hash.slice(0, 16),
          candidate_hash_sha256: hash,
          inferred_result: inferred,
          request_id: receipt.requestId,
          evidence_ids: evidenceIds,
          message: safeMessage,
          created_at: receipt.createdAt,
          ...(attempts !== undefined ? { attempts_remaining: attempts.remaining, attempts_limit: attempts.limit } : {}),
        };
        const summary = `submit candidate sha256=${hash.slice(0, 16)} result=${inferred}${attempts !== undefined ? ` attempts_remaining=${attempts.remaining}/${attempts.limit}` : ""}${safeMessage ? ` message=${safeMessage}` : ""}`;
        const result: AronaToolResult = {
          ok,
          summary,
          evidence_ids: evidenceIds,
          data,
        };
        if (!ok) result.error = safeMessage.length > 0 ? safeMessage : `submission ${inferred}`;
        return okResult(result);
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        const safe = truncateUtf8(scrubCandidate(redactor.redactString(raw), candidate), 1024);
        const anyErr = e as { kind?: unknown; code?: unknown; receipt?: { candidateHash?: string; inferredResult?: string } };
        const errKind = typeof anyErr?.kind === "string" ? anyErr.kind : typeof anyErr?.code === "string" ? anyErr.code : "SUBMIT_ERROR";
        const data: JsonObject = {
          error_code: errKind,
          inferred_result: errKind === "submission_gate" ? "gate_rejected" : "error",
        };
        if (anyErr?.receipt?.candidateHash) data.candidate_hash_prefix = anyErr.receipt.candidateHash.slice(0, 16);
        const result: AronaToolResult = {
          ok: false,
          summary: `submit failed (${errKind}): ${safe}`,
          error: safe,
          data,
        };
        return okResult(result);
      }
    },
  };
}

export function createTaskFinishTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  const db = services.db;

  /** Resolve total flags and accepted flags from supervisor state + DB baseline. */
  const flagProgress = (): { total: number | null; accepted: number; remaining: number | null; platformCompleted: boolean } => {
    let total: number | null =
      typeof challenge.challenge.flagsTotal === "number" && challenge.challenge.flagsTotal > 0 ? challenge.challenge.flagsTotal : null;
    let accepted = 0;
    try {
      for (const r of db.listSubmissions(challenge.challengeId)) {
        if (r.inferred_result === "gate_rejected" || r.inferred_result === "duplicate") continue;
        if (r.inferred_result === "accepted") accepted += 1;
      }
      const row = db.getChallenge(services.runId, challenge.challenge.uniqueCode);
      if (row) {
        if (total === null && typeof row.flags_total === "number" && row.flags_total > 0) total = row.flags_total;
        if (typeof row.flags_correct === "number" && row.flags_correct > accepted) accepted = row.flags_correct;
      }
    } catch {
      /* best effort */
    }
    const st = deps.getStatus?.();
    if (st && typeof st.flagsTotal === "number" && st.flagsTotal > 0 && total === null) total = st.flagsTotal;
    if (st && typeof st.flagsAccepted === "number" && st.flagsAccepted > accepted) accepted = st.flagsAccepted;
    let platformCompleted = challenge.challenge.isCompleted === true;
    try {
      const row = db.getChallenge(services.runId, challenge.challenge.uniqueCode);
      if (row?.status === "COMPLETED" && (total === null || accepted >= total)) platformCompleted = true;
    } catch {
      /* best effort */
    }
    const remaining = total !== null ? Math.max(0, total - accepted) : null;
    return { total, accepted, remaining, platformCompleted };
  };

  return {
    name: "arona_task_finish",
    label: "Finish task",
    description:
      "Signal to the supervisor that work on this challenge should stop (commander only). status must be one of completed, partial, budget_exhausted, failed. `completed` is only accepted when every expected flag is confirmed (or the total is unknown / the platform reports completion); if flags remain it returns INCOMPLETE_FLAGS and does not stop the task. Use `partial` with a handoff summary when some flags are accepted but others remain and time is short. summary is a short redacted handoff statement of what was achieved and what remains.",
    parameters: Type.Object({
      status: Type.Union([Type.Literal("completed"), Type.Literal("partial"), Type.Literal("budget_exhausted"), Type.Literal("failed")]),
      summary: Type.String({ minLength: 1, maxLength: 8192 }),
    }),
    execute: async (_toolCallId, params) => {
      if (deps.role !== "commander") {
        const r: AronaToolResult = { ok: false, summary: "arona_task_finish is only available to the commander", error: "FORBIDDEN_ROLE" };
        return errorResult(r, true);
      }
      const p = (params ?? {}) as { status?: unknown; summary?: unknown };
      const allowed = ["completed", "partial", "budget_exhausted", "failed"] as const;
      if (typeof p.status !== "string" || !(allowed as readonly string[]).includes(p.status)) {
        const r: AronaToolResult = { ok: false, summary: "status must be completed, partial, budget_exhausted or failed", error: "INVALID_STATUS" };
        return errorResult(r, true);
      }
      const status = p.status as (typeof allowed)[number];
      const safeSummary = truncateUtf8(redactor.redactString(typeof p.summary === "string" ? p.summary : ""), 2048);
      const progress = flagProgress();
      const knownRemaining = progress.total !== null && progress.remaining !== null && progress.remaining > 0;
      if (status === "completed" && knownRemaining && !progress.platformCompleted) {
        const r: AronaToolResult = {
          ok: false,
          summary:
            `INCOMPLETE_FLAGS: cannot finish as completed with ${progress.remaining} of ${progress.total} flag(s) remaining ` +
            `(accepted ${progress.accepted}/${progress.total}). Continue exploring for the remaining flags; ` +
            `if time is nearly out, call arona_task_finish with status "partial" or "budget_exhausted" and a handoff summary.`,
          error: "INCOMPLETE_FLAGS",
          data: {
            finished: false,
            status: "rejected",
            flags_accepted: progress.accepted,
            flags_total: progress.total,
            flags_remaining: progress.remaining,
          },
        };
        return errorResult(r, true);
      }
      let hookInvoked = false;
      try {
        if (typeof deps.onFinish === "function") {
          deps.onFinish({ status, summary: safeSummary });
          hookInvoked = true;
        }
      } catch (e) {
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 512);
        const r: AronaToolResult = { ok: false, summary: `onFinish hook failed: ${msg}`, error: msg };
        return errorResult(r, true);
      }
      const result: AronaToolResult = {
        ok: true,
        summary: `task finish requested: status=${status}`,
        data: {
          finished: true,
          status,
          summary: safeSummary,
          hook_invoked: hookInvoked,
          flags_accepted: progress.accepted,
          flags_total: progress.total,
          flags_remaining: progress.remaining,
        },
      };
      return okResult(result);
    },
  };
}

export function createDelegateTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  return {
    name: "arona_delegate",
    label: "Delegate task to specialist",
    description:
      "Enqueue a bounded specialist subtask (commander only) and return immediately with a job id. Roles: recon, web, binary, exploit, network, cloud, evasion, verifier. The specialist runs with its own context in the same workspace and returns a short summary plus evidence ids; poll with arona_delegate_wait. Only one delegation depth is allowed (specialists cannot delegate).",
    parameters: Type.Object({
      role: Type.Union(SPECIALIST_ROLES.map((r) => Type.Literal(r))),
      task: Type.String({ minLength: 1, maxLength: 8000 }),
      context_hint: Type.Optional(Type.String({ maxLength: 4000 })),
    }),
    execute: async (_toolCallId, params) => {
      if (deps.role !== "commander") {
        const r: AronaToolResult = { ok: false, summary: "arona_delegate is only available to the commander", error: "FORBIDDEN_ROLE" };
        return errorResult(r, true);
      }
      if (Date.now() > challenge.deadlineMs) return makeDeadlineResult();
      if (!deps.delegate || typeof deps.delegate.enqueue !== "function") {
        const r: AronaToolResult = { ok: false, summary: "delegation is unavailable (delegate manager not configured)", error: "DELEGATE_UNAVAILABLE" };
        return errorResult(r, true);
      }
      const p = (params ?? {}) as { role?: unknown; task?: unknown; context_hint?: unknown };
      if (typeof p.role !== "string" || !(SPECIALIST_ROLES as readonly string[]).includes(p.role)) {
        const r: AronaToolResult = { ok: false, summary: "role must be one of recon, web, binary, exploit, network, cloud, evasion, verifier", error: "INVALID_ROLE" };
        return errorResult(r, true);
      }
      if (typeof p.task !== "string" || p.task.trim().length === 0) {
        const r: AronaToolResult = { ok: false, summary: "task must be a non-empty string", error: "INVALID_TASK" };
        return errorResult(r, true);
      }
      try {
        const res = await deps.delegate.enqueue({
          role: p.role as SpecialistRole,
          task: p.task,
          ...(typeof p.context_hint === "string" && p.context_hint.length > 0 ? { contextHint: p.context_hint } : {}),
        });
        const jobId = res.jobId;
        const status = res.status;
        const result: AronaToolResult = {
          ok: true,
          summary: `delegate enqueued role=${p.role} job_id=${jobId} status=${status}`,
          data: { job_id: jobId, status, role: p.role },
        };
        return okResult(result);
      } catch (e) {
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 1024);
        const anyErr = e as { code?: unknown };
        const result: AronaToolResult = {
          ok: false,
          summary: `delegate rejected: ${msg}`,
          error: msg,
          data: { error_code: typeof anyErr?.code === "string" ? anyErr.code : "DELEGATE_REJECTED" },
        };
        return okResult(result);
      }
    },
  };
}

export function createDelegateWaitTool(deps: ToolBuildDeps): ToolDefinition {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  return {
    name: "arona_delegate_wait",
    label: "Wait for delegated job",
    description:
      "Wait for a delegated specialist job (commander only) up to timeout_s seconds (max 300) and return its status, short redacted summary, evidence ids and structured result. If still queued/running, call again.",
    parameters: Type.Object({
      job_id: Type.String({ minLength: 1, maxLength: 128 }),
      timeout_s: Type.Optional(Type.Number({ minimum: 0, maximum: 300 })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (deps.role !== "commander") {
        const r: AronaToolResult = { ok: false, summary: "arona_delegate_wait is only available to the commander", error: "FORBIDDEN_ROLE" };
        return errorResult(r, true);
      }
      if (!deps.delegate || typeof deps.delegate.wait !== "function") {
        const r: AronaToolResult = { ok: false, summary: "delegation is unavailable (delegate manager not configured)", error: "DELEGATE_UNAVAILABLE" };
        return errorResult(r, true);
      }
      const p = (params ?? {}) as { job_id?: unknown; timeout_s?: unknown };
      if (typeof p.job_id !== "string" || p.job_id.length === 0) {
        const r: AronaToolResult = { ok: false, summary: "job_id is required", error: "INVALID_JOB_ID" };
        return errorResult(r, true);
      }
      const remainingMs = Math.max(0, challenge.deadlineMs - Date.now());
      let timeoutSeconds = 60;
      if (typeof p.timeout_s === "number" && Number.isFinite(p.timeout_s)) timeoutSeconds = Math.max(0, Math.min(300, p.timeout_s));
      const timeoutMs = Math.min(Math.round(timeoutSeconds * 1000), Math.max(0, remainingMs));
      try {
        const res = await deps.delegate.wait(p.job_id, timeoutMs, signal);
        const jobId = res.jobId || p.job_id;
        const status = res.status;
        const ok = status === "done" || status === "running" || status === "queued";
        const safeSummaryText = res.summary ? truncateUtf8(redactor.redactString(res.summary), 4096) : "";
        const safeError = res.error ? truncateUtf8(redactor.redactString(res.error), 1024) : "";
        const evidenceIds = Array.isArray(res.evidenceIds) ? res.evidenceIds.filter((x) => typeof x === "string") : [];
        const data: JsonObject = {
          job_id: jobId,
          status,
          evidence_ids: evidenceIds,
        };
        if (safeSummaryText) data.summary = safeSummaryText;
        if (safeError) data.error = safeError;
        if (res.result !== undefined) data.result = redactor.redactValue(res.result) as JsonValue;
        const summary = truncateUtf8(
          `delegate job=${jobId} status=${status}${safeSummaryText ? `\n${safeSummaryText}` : ""}${safeError ? `\nerror: ${safeError}` : ""}`,
          4096,
        );
        const result: AronaToolResult = {
          ok,
          summary,
          evidence_ids: evidenceIds,
          data,
        };
        if (!ok) result.error = safeError || `delegate job ${status}`;
        return okResult(result);
      } catch (e) {
        const msg = truncateUtf8(redactor.redactString(e instanceof Error ? e.message : String(e)), 1024);
        const result: AronaToolResult = {
          ok: false,
          summary: `delegate wait failed: ${msg}`,
          error: msg,
          data: { job_id: p.job_id, status: "unknown" },
        };
        return okResult(result);
      }
    },
  };
}

/**
 * Build the Pi custom tools for a session, ordered per the contract tool list.
 * Commander receives submit/delegate/task_finish; specialist never does.
 */
export function buildTools(deps: ToolBuildDeps): ToolDefinition[] {
  const fsTools = createFsTools(deps);
  const byName = new Map<string, ToolDefinition>();
  for (const t of fsTools) byName.set(t.name, t);
  byName.set("arona_bash", createAronaBashTool(deps));
  byName.set("arona_record_evidence", createRecordEvidenceTool(deps));
  byName.set("arona_list_evidence", createListEvidenceTool(deps));
  byName.set("arona_task_status", createTaskStatusTool(deps));
  if (deps.role === "commander") {
    byName.set("arona_submit_flag", createSubmitFlagTool(deps));
    byName.set("arona_task_finish", createTaskFinishTool(deps));
    byName.set("arona_delegate", createDelegateTool(deps));
    byName.set("arona_delegate_wait", createDelegateWaitTool(deps));
  }
  const names = deps.role === "commander" ? COMMANDER_TOOL_NAMES : SPECIALIST_TOOL_NAMES;
  const tools: ToolDefinition[] = [];
  for (const name of names) {
    const def = byName.get(name);
    if (!def) continue;
    tools.push(wrapTool(def, deps));
  }
  return tools;
}

export { MAX_SNIPPET_BYTES };
