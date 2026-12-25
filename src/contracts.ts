/**
 * Cross-module contracts pinned by the main integrator.
 * Workers on the agent layer and the controller layer both code against these interfaces;
 * do not change field semantics without a status-doc update.
 */
import type { AronaConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { Redactor } from "./state/redact.js";
import type { AronaDb } from "./state/db.js";
import type { BenchmarkClient } from "./benchmark/client.js";
import type {
  AronaToolResult,
  DelegateRole,
  ExecRequest,
  ExecResult,
  JsonObject,
  JsonValue,
  NormalizedChallenge,
  SubmissionReceipt,
  SubmitFlagInput,
} from "./types.js";

export interface WorkspaceLayout {
  /** Absolute workspace root for this challenge. */
  root: string;
  /** Writable dirs owned by the tool UID. */
  scratch: string;
  artifacts: string;
  home: string;
  tmp: string;
  /** Root-only log dir for arona-exec artifacts. */
  logs: string;
}

export interface ChallengeContext {
  runId: string;
  /** Internal opaque id (generated). Never derived from untrusted unique_code. */
  challengeId: string;
  /** Normalized challenge metadata from the platform. */
  challenge: NormalizedChallenge;
  workspace: WorkspaceLayout;
  /** Root-only directory for Pi session JSONL files (0600). */
  sessionDir: string;
  /** Absolute deadline (epoch ms) for this task; tools check it before every call. */
  deadlineMs: number;
  /** Tool uid/gid assigned uniquely to this task. */
  toolUid: number;
  toolGid: number;
}

export interface CommanderOutcome {
  status: "completed" | "budget_exhausted" | "failed" | "aborted" | "capacity";
  flagsAccepted: number;
  flagsSubmitted: number;
  /** Short human summary (redacted). */
  summary: string;
  evidenceIds: string[];
  /** Error classification when status is failed. */
  error?: string;
}

/** Core services available to the trusted supervisor and tools. */
export interface AronaServices {
  config: AronaConfig;
  db: AronaDb;
  logger: Logger;
  redactor: Redactor;
  benchmark: BenchmarkClient;
  runId: string;
}

/** Runs one challenge's agent loop (commander + delegates) via the Pi SDK. */
export interface CommanderRunner {
  runChallenge(ctx: ChallengeContext, signal: AbortSignal): Promise<CommanderOutcome>;
  /** Cancel/flush all resources for a challenge (idempotent). */
  cleanup(challengeId: string): Promise<void>;
}

/** Thin Node-side wrapper around the Rust arona-exec binary. */
export interface ExecRunner {
  execute(req: Omit<ExecRequest, "schemaVersion">, opts?: { signal?: AbortSignal }): Promise<ExecResult>;
}

/** Evidence registration service (real exec outputs / files / observations). */
export interface EvidenceService {
  recordCommandOutput(input: {
    challengeId: string;
    toolCallId: string;
    exec: ExecResult;
    kind?: "command_output" | "http";
    confidence?: "observed" | "verified" | "hypothesis";
    extraSnippet?: string;
  }): EvidenceRecordLike;
  recordFile(input: { challengeId: string; toolCallId: string; workspace: WorkspaceLayout; relativePath: string; confidence?: "observed" | "verified" | "hypothesis" }): EvidenceRecordLike;
  list(challengeId: string): EvidenceRecordLike[];
  get(challengeId: string, evidenceId: string): EvidenceRecordLike | undefined;
}

export interface EvidenceRecordLike {
  id: string;
  challengeId: string;
  kind: "command_output" | "file" | "http" | "observation";
  sourceToolCallId: string;
  artifactPath?: string;
  sha256?: string;
  snippet: string;
  confidence: "observed" | "verified" | "hypothesis";
  createdAt: string;
}

/** Submission gate + benchmark submit orchestration (owns ALL submit traffic). */
export interface SubmissionGate {
  submit(challengeId: string, uniqueCode: string, input: SubmitFlagInput, ctx: { deadlineMs?: number; signal?: AbortSignal }): Promise<{
    receipt: SubmissionReceipt;
    message: string;
  }>;
}

/** Storage quota manager. */
export interface StorageManager {
  readonly perTaskLimitBytes: number;
  readonly totalLimitBytes: number;
  /** Throws QuotaError when writing `additionalBytes` would exceed quota after GC attempt. */
  reserve(challengeId: string, requestedBytes: number): void;
  /** Record a workspace file as an artifact; returns stored metadata. */
  registerArtifact(challengeId: string, relativePath: string, kind?: string): { size: number; sha256: string; path: string } | null;
  /** Sum of tracked bytes for a challenge. */
  usedBytes(challengeId: string): number;
  /** Sum of all tracked bytes. */
  totalUsedBytes(): number;
  /** Clean oldest non-evidence transient files when over threshold. */
  gc(): number;
}

export type { DelegateRole, JsonObject, JsonValue, AronaToolResult };
