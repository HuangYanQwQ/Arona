/**
 * Evidence service (docs/CONTRACTS.md §4.1).
 *
 * Evidence can only be derived from real tool executions, files present in the challenge
 * workspace, or existing tool_calls rows bound by the supervisor — the model can never inject
 * arbitrary "evidence" text. All snippets are redacted and truncated to 4 KiB.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AronaServices, EvidenceRecordLike, EvidenceService, WorkspaceLayout } from "../contracts.js";
import type { EvidenceConfidence, EvidenceKind, ExecResult } from "../types.js";
import type { Redactor } from "../state/redact.js";
import { nowIso, randomId, sha256Hex, type EvidenceRow } from "../state/db.js";
import { stableChallengeLogsRoot, stableChallengeWorkspaceRoot } from "../state/layout.js";

export const MAX_SNIPPET_BYTES = 4096;
export const TRUNCATION_MARKER = "…[truncated]";
export const MAX_FILE_EVIDENCE_BYTES = 64 * 1024 * 1024;
const MAX_HASH_TEXT_BYTES = 2 * 1024 * 1024;

export class EvidenceError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? `evidence error: ${code}`);
    this.name = "EvidenceError";
    this.code = code;
  }
}

interface ToolCallRow {
  id: string;
  challenge_id: string;
  session_id: string | null;
  tool_name: string;
  args_summary: string;
  result_summary: string;
  artifact_path: string | null;
  sha256: string | null;
  created_at: string;
}

export interface BindToolCallInput {
  challengeId: string;
  toolCallId: string;
  artifactPath?: string;
  sha256?: string;
  snippet?: string;
  toolName: string;
  /** Optional extras (not required by the pinned contract; used by the tool layer). */
  sessionId?: string | null;
  argsSummary?: string;
  resultSummary?: string;
  /** Optional hint to refine artifact snippet derivation. */
  retained?: boolean;
}

export interface EvidenceServiceDeps {
  services: AronaServices;
  redactor?: Redactor;
}

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

function truncateBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER);
  const room = Math.max(0, maxBytes - markerBytes);
  // Avoid splitting a multi-byte UTF-8 sequence.
  let cut = room;
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return { text: buf.subarray(0, cut).toString("utf8") + TRUNCATION_MARKER, truncated: true };
}

function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readPrefix(path: string, maxBytes: number): { buf: Buffer; size: number; fileSize: number } {
  const st = statSync(path);
  const toRead = Math.min(st.size, maxBytes);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, toRead));
    const n = toRead > 0 ? readSync(fd, buf, 0, toRead, 0) : 0;
    return { buf: buf.subarray(0, n), size: st.size, fileSize: st.size };
  } finally {
    closeSync(fd);
  }
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export function createEvidenceService(deps: EvidenceServiceDeps): EvidenceService {
  const { services } = deps;
  const { config, db } = services;
  const redactor: Redactor = deps.redactor ?? services.redactor;

  // Stable per-challenge layout shared with scheduler/storage (see src/state/layout.ts).
  const workspaceRootFor = (challengeId: string): string => stableChallengeWorkspaceRoot(config, challengeId);

  const makeSnippet = (raw: string, wasTruncated = false): string => {
    const redacted = redactor.redactString(raw);
    const t = truncateBytes(redacted, MAX_SNIPPET_BYTES);
    if (wasTruncated && !t.truncated) {
      // Preserve the explicit truncation marker from the upstream output when it still fits.
      const withMarker = truncateBytes(`${redacted}\n${TRUNCATION_MARKER}`, MAX_SNIPPET_BYTES);
      return withMarker.text;
    }
    return t.text;
  };

  const getToolCallRow = (challengeId: string, toolCallId: string): ToolCallRow | undefined => {
    const row = db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(toolCallId) as unknown as ToolCallRow | undefined;
    if (!row) return undefined;
    if (row.challenge_id !== challengeId) return undefined;
    return row;
  };

  /** Only allow reading artifact files under the run's logs / workspace tree. */
  const readArtifactPath = (challengeId: string, artifactPath: string): { path?: string } => {
    if (!artifactPath || artifactPath.includes("\0")) return {};
    const wsRoot = realpathOrUndefined(workspaceRootFor(challengeId)) ?? resolve(workspaceRootFor(challengeId));
    const logsRoot = realpathOrUndefined(stableChallengeLogsRoot(config, challengeId)) ?? resolve(stableChallengeLogsRoot(config, challengeId));
    const candidate = isAbsolute(artifactPath) ? resolve(artifactPath) : resolve(wsRoot, artifactPath);
    const real = realpathOrUndefined(candidate);
    if (!real) return {};
    const st = statSync(real);
    if (!st.isFile()) return {};
    const allowed = [wsRoot, logsRoot].some((root) => isInside(root, real));
    if (!allowed) return {};
    return { path: real };
  };

  const sanitizeArtifactPath = (challengeId: string, rawPath: string | null): string | undefined => {
    if (!rawPath) return undefined;
    if (!isAbsolute(rawPath)) {
      if (rawPath.split(/[\\/]/).some((s) => s === "..")) return undefined;
      return rawPath.split("\\").join("/");
    }
    const wsRoot = realpathOrUndefined(workspaceRootFor(challengeId)) ?? resolve(workspaceRootFor(challengeId));
    const real = realpathOrUndefined(rawPath);
    if (real && isInside(wsRoot, real)) return relative(wsRoot, real).split("\\").join("/");
    // Root-only log paths are never exposed to the model.
    return undefined;
  };

  const mapRow = (row: EvidenceRow): EvidenceRecordLike => {
    const artifactPath = sanitizeArtifactPath(row.challenge_id, row.path);
    return {
      id: row.id,
      challengeId: row.challenge_id,
      kind: row.kind as EvidenceKind,
      sourceToolCallId: row.source_tool_call_id,
      ...(artifactPath !== undefined ? { artifactPath } : {}),
      ...(row.sha256 ? { sha256: row.sha256 } : {}),
      snippet: redactor.redactString(row.snippet),
      confidence: (row.confidence as EvidenceConfidence) ?? "observed",
      createdAt: row.created_at,
    };
  };

  const insertEvidenceRow = (row: EvidenceRow): EvidenceRecordLike => {
    db.transaction(() => {
      db.insertEvidence(row);
    });
    return mapRow(row);
  };

  /** Derive snippet from an artifact file (first 4 KiB, redacted, binary-aware). */
  const snippetFromArtifact = (file: string): string => {
    let res: { buf: Buffer; size: number };
    try {
      res = readPrefix(file, MAX_SNIPPET_BYTES);
    } catch {
      return "";
    }
    if (res.size === 0) return "";
    if (isBinaryBuffer(res.buf)) return `[binary file, ${res.size} bytes]`;
    const hasMore = res.size > res.buf.byteLength;
    return makeSnippet(res.buf.toString("utf8"), hasMore);
  };

  const bindToolCall = (input: BindToolCallInput): void => {
    if (!input.challengeId || !input.toolCallId || !input.toolName) {
      throw new EvidenceError("INVALID_INPUT", "challengeId, toolCallId and toolName are required");
    }
    const existing = db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(input.toolCallId) as unknown as ToolCallRow | undefined;

    let artifactPath = input.artifactPath !== undefined ? input.artifactPath : (existing?.artifact_path ?? null);
    let sha256 = input.sha256 !== undefined ? input.sha256 : (existing?.sha256 ?? null);
    let resultSummary = input.snippet !== undefined ? input.snippet : input.resultSummary !== undefined ? input.resultSummary : (existing?.result_summary ?? "");

    if (sha256 === null && artifactPath) {
      const resolved = readArtifactPath(input.challengeId, artifactPath);
      if (resolved.path) {
        try {
          sha256 = sha256File(resolved.path);
        } catch {
          /* leave null */
        }
      }
    }
    if ((resultSummary === "" || resultSummary === undefined) && artifactPath) {
      const resolved = readArtifactPath(input.challengeId, artifactPath);
      if (resolved.path) resultSummary = snippetFromArtifact(resolved.path);
    }
    if (artifactPath) {
      // Store the real path (absolute) for root-only bookkeeping; sanitized on read.
      const resolved = readArtifactPath(input.challengeId, artifactPath);
      if (resolved.path) artifactPath = resolved.path;
    }
    const rec = {
      id: input.toolCallId,
      challenge_id: input.challengeId,
      session_id: input.sessionId !== undefined ? input.sessionId : (existing?.session_id ?? null),
      tool_name: input.toolName,
      args_summary: input.argsSummary !== undefined ? input.argsSummary : (existing?.args_summary ?? ""),
      result_summary: resultSummary ?? "",
      artifact_path: artifactPath || null,
      sha256: sha256 || null,
      created_at: existing?.created_at ?? nowIso(),
    };
    db.prepare(
      `INSERT OR REPLACE INTO tool_calls (id, challenge_id, session_id, tool_name, args_summary, result_summary, artifact_path, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rec.id, rec.challenge_id, rec.session_id, rec.tool_name, rec.args_summary, rec.result_summary, rec.artifact_path, rec.sha256, rec.created_at);
  };

  const recordCommandOutput: EvidenceService["recordCommandOutput"] = (input) => {
    const kind: EvidenceKind = input.kind ?? "command_output";
    const confidence: EvidenceConfidence = input.confidence ?? "observed";
    const stdout = input.exec.stdout ?? "";
    const stderr = input.exec.stderr ?? "";
    const boundedOut = Buffer.from(stdout, "utf8").subarray(0, MAX_HASH_TEXT_BYTES).toString("utf8");
    const boundedErr = Buffer.from(stderr, "utf8").subarray(0, MAX_HASH_TEXT_BYTES).toString("utf8");
    const sha = sha256Hex(`${boundedOut}\n---stderr---\n${boundedErr}`);

    const existing = db.findEvidenceByFingerprint(input.challengeId, sha, input.toolCallId);
    if (existing) return mapRow(existing);

    const tc = getToolCallRow(input.challengeId, input.toolCallId);
    const source = tc?.tool_name && tc.tool_name.length > 0 ? tc.tool_name : "arona-exec";

    let snippetSource = stdout;
    let upstreamTruncated = input.exec.stdoutTruncated;
    if (stdout.trim().length === 0) {
      snippetSource = stderr;
      upstreamTruncated = input.exec.stderrTruncated;
    }
    let snippet = makeSnippet(snippetSource, upstreamTruncated);
    if (input.extraSnippet && input.extraSnippet.trim().length > 0) {
      const extra = truncateBytes(redactor.redactString(input.extraSnippet), 512);
      snippet = truncateBytes(`${snippet}\n[extra] ${extra.text}`, MAX_SNIPPET_BYTES).text;
    }

    const row: EvidenceRow = {
      id: randomId("ev-"),
      challenge_id: input.challengeId,
      kind,
      source,
      source_tool_call_id: input.toolCallId,
      path: null,
      sha256: sha,
      snippet,
      confidence,
      created_at: nowIso(),
    };
    return insertEvidenceRow(row);
  };

  const recordFile: EvidenceService["recordFile"] = (input) => {
    const confidence: EvidenceConfidence = input.confidence ?? "observed";
    const wsRoot = realpathOrUndefined(input.workspace.root);
    if (!wsRoot) throw new EvidenceError("WORKSPACE_NOT_FOUND", "workspace root does not exist");
    const rel = input.relativePath;
    if (typeof rel !== "string" || rel.length === 0 || rel.includes("\0") || isAbsolute(rel)) {
      throw new EvidenceError("PATH_ESCAPE", "relative_path must be a workspace-relative path");
    }
    const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0);
    if (segments.length === 0 || segments.some((s) => s === "..")) {
      throw new EvidenceError("PATH_ESCAPE", "path traversal is not allowed");
    }
    // Reject any symlink component between the workspace root and the file (symlink escapes and
    // symlinked workspace dirs both fail closed); the final component must be a regular file.
    let cursor = wsRoot;
    for (let i = 0; i < segments.length; i++) {
      cursor = resolve(cursor, segments[i]!);
      if (!isInside(wsRoot, cursor)) throw new EvidenceError("PATH_ESCAPE", "path escapes workspace");
      let lst;
      try {
        lst = lstatSync(cursor);
      } catch {
        throw new EvidenceError("FILE_NOT_FOUND", "file does not exist");
      }
      if (lst.isSymbolicLink()) {
        if (i < segments.length - 1) throw new EvidenceError("PATH_ESCAPE", "symlinked directory is not allowed");
        // Final component: allow a symlink only if its target stays inside the workspace.
        const target = realpathOrUndefined(cursor);
        if (!target || !isInside(wsRoot, target)) throw new EvidenceError("PATH_ESCAPE", "path resolves outside workspace");
      }
      if (i === segments.length - 1 && !lst.isFile() && !lst.isSymbolicLink()) {
        throw new EvidenceError("NOT_REGULAR_FILE", "not a regular file");
      }
    }
    const abs = cursor;
    const real = realpathOrUndefined(abs);
    if (!real || !isInside(wsRoot, real)) throw new EvidenceError("PATH_ESCAPE", "path resolves outside workspace");
    let st;
    try {
      st = statSync(real);
    } catch {
      throw new EvidenceError("FILE_NOT_FOUND", "file does not exist");
    }
    if (!st.isFile()) throw new EvidenceError("NOT_REGULAR_FILE", "not a regular file");
    if (st.size > MAX_FILE_EVIDENCE_BYTES) throw new EvidenceError("FILE_TOO_LARGE", `file exceeds ${MAX_FILE_EVIDENCE_BYTES} bytes`);

    const sha = sha256File(real);
    const relPosix = relative(wsRoot, real).split("\\").join("/");

    const existing = db
      .prepare("SELECT * FROM evidence WHERE challenge_id = ? AND sha256 = ? AND source_tool_call_id = ? AND path = ?")
      .get(input.challengeId, sha, input.toolCallId, relPosix) as unknown as EvidenceRow | undefined;
    if (existing) return mapRow(existing);

    let snippet: string;
    const prefix = readPrefix(real, MAX_SNIPPET_BYTES);
    if (isBinaryBuffer(prefix.buf)) {
      snippet = `[binary file, ${st.size} bytes]`;
    } else {
      snippet = makeSnippet(prefix.buf.toString("utf8"), st.size > prefix.buf.byteLength);
    }

    const tc = getToolCallRow(input.challengeId, input.toolCallId);
    const source = tc?.tool_name && tc.tool_name.length > 0 ? tc.tool_name : "arona_record_evidence";

    const row: EvidenceRow = {
      id: randomId("ev-"),
      challenge_id: input.challengeId,
      kind: "file",
      source,
      source_tool_call_id: input.toolCallId,
      path: relPosix,
      sha256: sha,
      snippet,
      confidence,
      created_at: nowIso(),
    };
    return insertEvidenceRow(row);
  };

  const recordFromToolCall: EvidenceService["recordFromToolCall"] = (input) => {
    const tc = getToolCallRow(input.challengeId, input.toolCallId);
    if (!tc) throw new EvidenceError("TOOL_CALL_NOT_FOUND", "no recorded tool call for this challenge and tool call id");
    // Evidence must derive from real executed output, never from the evidence tool's own call or
    // other non-exec bookkeeping rows: command_output/http/observation require an arona_exec
    // (arona_bash) call with an output artifact or stdout/stderr hash. File evidence uses recordFile.
    if (tc.tool_name !== "arona_bash") {
      throw new EvidenceError(
        "NOT_EXEC_OUTPUT",
        input.kind === "observation"
          ? "observation evidence must derive from an arona_bash tool call output"
          : `${input.kind} evidence must derive from an arona_bash command output`,
      );
    }
    if ((tc.artifact_path === null || tc.artifact_path === undefined) && (tc.sha256 === null || tc.sha256 === undefined)) {
      throw new EvidenceError("NOT_EXEC_OUTPUT", "tool call has no recorded output artifact or hash");
    }

    const artifact = tc.artifact_path ? readArtifactPath(input.challengeId, tc.artifact_path) : {};
    let sha = tc.sha256 ?? null;
    let snippetSource: string | undefined;
    let upstreamTruncated = false;

    if (artifact.path) {
      try {
        if (!sha) sha = sha256File(artifact.path);
        const prefix = readPrefix(artifact.path, MAX_SNIPPET_BYTES);
        if (isBinaryBuffer(prefix.buf)) {
          snippetSource = `[binary file, ${statSync(artifact.path).size} bytes]`;
        } else {
          snippetSource = prefix.buf.toString("utf8");
          upstreamTruncated = statSync(artifact.path).size > prefix.buf.byteLength;
        }
      } catch {
        /* fall back to result_summary */
      }
    }
    if (snippetSource === undefined) {
      snippetSource = tc.result_summary ?? "";
      if (!sha && snippetSource.length > 0) sha = sha256Hex(snippetSource);
    }

    // Dedupe: same evidence (challenge + sha + toolCallId) returns the existing record.
    if (sha) {
      const existing = db.findEvidenceByFingerprint(input.challengeId, sha, input.toolCallId);
      if (existing) return mapRow(existing);
    }
    // Without sha we cannot fingerprint; still dedupe by (toolCallId, kind/source) to avoid duplicates on empty output.
    if (!sha) {
      const existingNoSha = db
        .prepare("SELECT * FROM evidence WHERE challenge_id = ? AND source_tool_call_id = ? AND sha256 IS NULL LIMIT 1")
        .get(input.challengeId, input.toolCallId) as unknown as EvidenceRow | undefined;
      if (existingNoSha) return mapRow(existingNoSha);
    }

    let snippet = makeSnippet(snippetSource ?? "", upstreamTruncated);
    if (input.note && input.note.trim().length > 0) {
      const note = truncateBytes(redactor.redactString(input.note), 512);
      snippet = truncateBytes(`${snippet}\n[note] ${note.text}`, MAX_SNIPPET_BYTES).text;
    }
    if (snippet.length === 0) snippet = "(empty output)";

    const row: EvidenceRow = {
      id: randomId("ev-"),
      challenge_id: input.challengeId,
      kind: input.kind,
      source: tc.tool_name && tc.tool_name.length > 0 ? tc.tool_name : "tool_call",
      source_tool_call_id: input.toolCallId,
      path: artifact.path ? sanitizeArtifactPath(input.challengeId, artifact.path) ?? null : null,
      sha256: sha,
      snippet,
      confidence: input.confidence,
      created_at: nowIso(),
    };
    return insertEvidenceRow(row);
  };

  const list = (challengeId: string): EvidenceRecordLike[] => {
    return db.listEvidence(challengeId).map(mapRow);
  };

  const get = (challengeId: string, evidenceId: string): EvidenceRecordLike | undefined => {
    const row = db.getEvidence(challengeId, evidenceId);
    return row ? mapRow(row) : undefined;
  };

  return {
    bindToolCall,
    recordCommandOutput,
    recordFile,
    recordFromToolCall,
    list,
    get,
  };
}
