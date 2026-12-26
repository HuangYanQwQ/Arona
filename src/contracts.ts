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
  SpecialistRole,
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
  /**
   * "completed": all flags confirmed (or platform completed / unknown total with progress).
   * "partial": some flags accepted (or commander reported completion) but flags_total is known
   *            and not yet reached; the scheduler keeps the challenge retryable.
   */
  status: "completed" | "partial" | "budget_exhausted" | "failed" | "aborted" | "capacity";
  flagsAccepted: number;
  flagsSubmitted: number;
  /** Short human summary (redacted). */
  summary: string;
  evidenceIds: string[];
  /** Error classification when status is failed/partial (e.g. INCOMPLETE_FLAGS, MODEL_ERROR_UNRECOVERED). */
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
  /** Dispose shared runtime (model runtime, executors); called once at run end. */
  dispose?(): Promise<void>;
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
  /**
   * Bind evidence to an ALREADY-RECORDED tool call (by toolCallId): derives the snippet/hash
   * from the persisted output artifact (root-only logs) — the model cannot fabricate text.
   * kind: command_output | http | observation all derive from the tool call's stored output.
   */
  recordFromToolCall(input: { challengeId: string; toolCallId: string; kind: "command_output" | "http" | "observation"; confidence: "observed" | "verified" | "hypothesis"; note?: string }): EvidenceRecordLike;
  /** Register a tool call id -> stored output artifact mapping (supervisor-side, before the model calls record_evidence). */
  bindToolCall(input: { challengeId: string; toolCallId: string; artifactPath?: string; sha256?: string; snippet?: string; toolName: string }): void;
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
    /** Remaining real submission attempts for this challenge after this call (when supported). */
    attemptsRemaining?: number;
    /** Effective per-challenge submission limit (when supported). */
    attemptsLimit?: number;
  }>;
  /** Remaining attempts/limit for a challenge (optional; used by arona_submit_flag/task_status). */
  remainingAttempts?(challengeId: string, uniqueCode?: string): { remaining: number; limit: number } | undefined;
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

/**
 * Delegate job manager contract. Implemented by the agent layer (commander owns it),
 * consumed by the tool layer's `arona_delegate` / `arona_delegate_wait` definitions.
 */
export interface DelegateManager {
  enqueue(input: { role: SpecialistRole; task: string; contextHint?: string }): Promise<{ jobId: string; status: string }>;
  wait(jobId: string, timeoutMs?: number, signal?: AbortSignal): Promise<DelegateWaitResult>;
}

export interface DelegateWaitResult {
  jobId: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled" | "unknown";
  summary?: string;
  evidenceIds?: string[];
  result?: JsonObject;
  error?: string;
}

/**
 * Dependencies passed by the agent layer to `src/tools/index.ts#buildTools`.
 * The tool layer must NOT import the agent layer; it only uses this contract.
 */
export interface ToolBuildDeps {
  services: AronaServices;
  challenge: ChallengeContext;
  executor: ExecRunner;
  evidence: EvidenceService;
  submission: SubmissionGate;
  storage: StorageManager;
  /** Commander sees delegate + submit + task_finish; specialist never does. */
  role: "commander" | "specialist";
  sessionId: string;
  /** Present only for role === "commander". */
  delegate?: DelegateManager;
  /** Commander callback used by arona_task_finish to signal intent to stop. `partial` = incomplete flags handoff. */
  onFinish?: (input: { status: "completed" | "budget_exhausted" | "failed" | "partial"; summary: string }) => void;
  /** Optional hook to inspect/record every tool event (toolCallId -> exec result) for evidence binding. */
  onToolEvent?: (event: { type: "start" | "end"; toolCallId: string; toolName: string; args?: unknown; isError?: boolean }) => void;
  /** Optional status getter for arona_task_status (flagsAccepted = effective accepted incl. platform baseline). */
  getStatus?: () => { status: string; flagsAccepted: number; flagsSubmitted: number; turns: number; remainingMs: number; flagsTotal?: number | null };
}

/**
 * Pinned tool-layer exports (src/tools/index.ts):
 *   export function buildTools(deps: ToolBuildDeps): ToolDefinition[]  // Pi SDK ToolDefinition
 *   export const COMMANDER_TOOL_NAMES / SPECIALIST_TOOL_NAMES
 *   export function toolResultJson(r: AronaToolResult): string
 *
 * Pinned tool-layer factory exports:
 *   src/tools/exec.ts        export function createExecRunner(opts: { binaryPath: string; config: AronaConfig; logger: Logger; allowNonRootDev?: boolean }): ExecRunner
 *   src/tools/evidence.ts    export function createEvidenceService(deps: { services: AronaServices; }): EvidenceService
 *   src/state/artifacts.ts   export function createStorageManager(deps: { services: AronaServices; }): StorageManager
 *   src/controller/submission.ts export function createSubmissionGate(deps: { services: AronaServices; evidence?: EvidenceService; verifierRequired?: boolean; maxSubmissionsPerTask?: number }): SubmissionGate
 *   src/controller/report.ts export function buildRunReport(db: AronaDb, runId: string, extra?: JsonObject): JsonObject
 *
 * Pinned agent-layer exports (src/agent/index.ts):
 *   export async function createAronaModelRuntime(config: AronaConfig, opts?: { redactor?: Redactor }): Promise<{ runtime: ModelRuntime; model: Model<any>; dispose(): Promise<void> }>
 *   export function createCommanderRunner(deps: { services: AronaServices; config: AronaConfig; logger: Logger; toolFactory?: (deps: ToolBuildDeps) => ToolDefinition[] }): CommanderRunner
 *
 * Names of tools exposed to the model:
 *   commander: arona_bash, arona_read, arona_write, arona_edit, arona_ls, arona_grep,
 *              arona_record_evidence, arona_list_evidence, arona_submit_flag,
 *              arona_task_status, arona_task_finish, arona_delegate, arona_delegate_wait
 *   specialist: arona_bash, arona_read, arona_write, arona_edit, arona_ls, arona_grep,
 *              arona_record_evidence, arona_list_evidence, arona_task_status
 */

export type { DelegateRole, JsonObject, JsonValue, AronaToolResult };
