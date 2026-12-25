import type { JsonObject, NormalizedChallenge } from "../types.js";

export type { NormalizedChallenge, JsonObject };

export class AronaBenchmarkError extends Error {
  readonly kind: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(kind: string, message: string, opts: { status?: number; retryable?: boolean; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = shapeName(kind);
    this.kind = kind;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
  }
}

function shapeName(kind: string): string {
  switch (kind) {
    case "auth":
      return "AuthError";
    case "prefix_unavailable":
      return "PrefixUnavailable";
    case "capacity":
      return "CapacityUnavailable";
    case "transient":
      return "TransientError";
    case "contract":
      return "ContractError";
    case "submission_rejected":
      return "SubmissionRejected";
    case "submission_ambiguous":
      return "SubmissionAmbiguous";
    case "submission_gate":
      return "SubmissionGateRejected";
    case "config":
      return "ConfigError";
    default:
      return "BenchmarkError";
  }
}

export class AuthError extends AronaBenchmarkError {
  constructor(status: number) {
    super("auth", `Benchmark auth failed (HTTP ${status})`, { status, retryable: false });
  }
}

export class PrefixUnavailable extends AronaBenchmarkError {
  constructor(status: number = 404) {
    super("prefix_unavailable", `Benchmark API prefix unavailable (HTTP ${status})`, { status, retryable: false });
  }
}

export class CapacityUnavailable extends AronaBenchmarkError {
  constructor(reason: string, status?: number, retryAfterMs?: number) {
    super("capacity", `Benchmark capacity unavailable: ${reason}`, { status, retryable: true });
    this.retryAfterMs = retryAfterMs;
  }
  readonly retryAfterMs?: number;
}

export class TransientError extends AronaBenchmarkError {
  constructor(message: string, status?: number, cause?: unknown) {
    super("transient", message, { status, retryable: true, cause });
  }
}

export class ContractError extends AronaBenchmarkError {
  constructor(message: string, detail?: string) {
    super("contract", detail ? `${message} (${detail})` : message, { retryable: false });
  }
}

export class SubmissionRejected extends AronaBenchmarkError {
  constructor(message: string, responseJson: JsonObject) {
    super("submission_rejected", message, { retryable: false });
    this.responseJson = responseJson;
  }
  readonly responseJson: JsonObject;
}

export class SubmissionAmbiguous extends AronaBenchmarkError {
  constructor(message: string, responseJson: JsonObject) {
    super("submission_ambiguous", message, { retryable: false });
    this.responseJson = responseJson;
  }
  readonly responseJson: JsonObject;
}

/**
 * TSecBench v1 / SDK error codes carried in platform JSON bodies:
 *   task_not_found (404) | challenge_not_found (404) | invalid_state (409) |
 *   duplicate (409) | resource_unavailable (503) | internal_error (500)
 */
export type PlatformErrorCode =
  | "task_not_found"
  | "challenge_not_found"
  | "invalid_state"
  | "duplicate"
  | "resource_unavailable"
  | "internal_error";

export type SubmitOutcome = "accepted" | "rejected" | "ambiguous";

export interface SubmitResponse {
  outcome: SubmitOutcome;
  requestId: string;
  raw: JsonObject;
  message?: string;
}

export interface ListResponse {
  challenges: NormalizedChallenge[];
  rawShape: "array" | "challenges" | "tasks" | "data" | "unknown";
  raw: JsonObject | unknown[];
}

export interface StartResponse {
  uniqueCode: string;
  addresses: string[];
  containerStatus: string | null;
  raw: JsonObject;
  needsInspection: boolean;
}

export interface CloseResponse {
  ok: boolean;
  status?: number;
  raw?: JsonObject;
  error?: string;
}

/** Platform business error (v1 contract: 4xx/5xx JSON {code, message, detail}). */
export class PlatformError extends AronaBenchmarkError {
  readonly code: string;
  readonly detail: JsonObject;

  constructor(code: string, message: string, status: number, detail: JsonObject = {}) {
    super(code === "duplicate" ? "submission_rejected" : "platform_error", `${code}: ${message}`, { status, retryable: code === "resource_unavailable" });
    this.name = `PlatformError(${code})`;
    this.code = code;
    this.detail = detail;
  }
}

/** True for v1 codes that mean the challenge container slot is unavailable for now. */
export function isPlatformCapacityError(e: unknown): boolean {
  if (!(e instanceof PlatformError)) return false;
  return e.code === "resource_unavailable" || (e.code === "invalid_state" && /max\s*active/i.test(e.message));
}

export interface BenchmarkClientOptions {
  baseUrl: string;
  token: { revealForTrustedUse(): string };
  apiPrefix: string;
  requestTimeoutMs: number;
  maxResponseBytes?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  userAgentVersion?: string;
  /** Deterministic sleeper for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff for tests. */
  retryBaseMs?: number;
  maxRetries?: number;
  random?: () => number;
}
