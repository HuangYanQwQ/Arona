/**
 * Shared frozen types for Arona (docs/CONTRACTS.md v0.1).
 * All modules import these; do not redefine structurally incompatible variants elsewhere.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

/** Normalized challenge record from benchmark list responses. */
export interface NormalizedChallenge {
  uniqueCode: string;
  name?: string;
  descriptionText?: string;
  /** Raw public fields (never auth material); depth/string-length bounded. */
  rawPublic: JsonObject;
  isCompleted: boolean;
  flagsTotal: number | null;
  flagsCorrect: number | null;
  containerStatus: string | null;
  addresses: string[];
  addressNeedsInspection?: boolean;
}

/** Structured tool result contract shared by all Arona tools. */
export interface AronaToolResult {
  ok: boolean;
  summary: string;
  data?: JsonValue;
  artifacts?: string[];
  evidence_ids?: string[];
  exit_code?: number;
  signal?: string | null;
  timed_out?: boolean;
  truncated?: boolean;
  stored_output_path?: string;
  error?: string;
}

export type EvidenceKind = "command_output" | "file" | "http" | "observation";
export type EvidenceConfidence = "observed" | "verified" | "hypothesis";

export interface EvidenceRecord {
  id: string;
  challengeId: string;
  kind: EvidenceKind;
  sourceToolCallId: string;
  artifactPath?: string;
  sha256?: string;
  /** <= 4 KiB, redacted/truncated markers explicit. */
  snippet: string;
  confidence: EvidenceConfidence;
  createdAt: string;
}

export interface SubmissionReceipt {
  id: string;
  challengeId: string;
  candidateHash: string;
  evidenceIds: string[];
  requestId: string;
  responseJson: JsonObject;
  inferredResult: "accepted" | "rejected" | "ambiguous" | "pending" | "duplicate" | "gate_rejected";
  createdAt: string;
}

export interface SubmitFlagInput {
  candidate: string;
  evidenceIds: string[];
  rationale: string;
  confirmedByVerifier?: boolean;
}

export type SchedulerState =
  | "DISCOVERED"
  | "STARTING"
  | "ACTIVE"
  | "SUBMITTING"
  | "COMPLETED"
  | "PARTIAL"
  | "CAPACITY_WAIT"
  | "BUDGET_EXHAUSTED"
  | "FAILED_RETRYABLE"
  | "FAILED_TERMINAL"
  | "CLOSING"
  | "CLOSED";

export type SpecialistRole = "recon" | "web" | "binary" | "exploit" | "network" | "cloud" | "evasion" | "verifier";

/** JSON request sent to arona-exec via stdin (`--json`). */
export interface ExecRequest {
  schemaVersion: 1;
  requestId: string;
  challengeId: string;
  uid: number;
  gid: number;
  cwd: string;
  workspaceRoot: string;
  argv: string[];
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  maxFileBytes: number;
  /** Optional root-owned directory where full stdout/stderr logs are saved (0600). */
  outputDir?: string;
  /** Grace period between SIGTERM and SIGKILL for the process group (ms). Default 2000. */
  graceMs?: number;
  rlimits?: {
    nofile?: number;
    nproc?: number;
    fsize?: number;
    as?: number;
  };
}

/** JSON result printed by arona-exec on stdout. */
export interface ExecResult {
  schemaVersion: 1;
  requestId: string;
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutArtifact?: string;
  stderrArtifact?: string;
  /** Artifact ids recorded by supervisor (never raw root paths exposed to the model). */
  error?: string;
  errorCode?: string;
  /** Optional tool-visible artifact ids when outputDir was supplied. */
  artifacts?: Array<{ stream: "stdout" | "stderr"; id: string; path: string; bytes: number; truncated: boolean }>;
}

export type DelegateRole = SpecialistRole;

export interface DelegateJobRecord {
  id: string;
  challengeId: string;
  parentSession: string;
  role: DelegateRole;
  task: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  resultJson: JsonObject | null;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export const ARONA_VERSION = "0.1.0";
