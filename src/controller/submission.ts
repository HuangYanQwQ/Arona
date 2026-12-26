/**
 * Submission gate: owns ALL benchmark submit traffic.
 *
 * Invariants (docs/CONTRACTS.md §4.2):
 *  - candidate is validated and only ever lives in memory; DB/logs store sha256(challengeId + "\0" + candidate) only.
 *  - at least one evidence id, belonging to the same challenge and traceable to a real tool call/artifact.
 *  - duplicate candidates are never POSTed twice (unique (challenge_id, candidate_hash)).
 *  - submissions per challenge are bounded (default 16, configurable).
 *  - explicit rejection is recorded; ambiguous outcomes are verified via list refresh; never guessed.
 *  - AuthError propagates for scheduler fail-fast.
 */
import type { AronaServices, EvidenceService, SubmissionGate } from "../contracts.js";
import type { EvidenceRow, SubmissionRow } from "../state/db.js";
import { candidateHash, nowIso, randomId } from "../state/db.js";
import type { JsonObject, JsonValue, SubmissionReceipt, SubmitFlagInput } from "../types.js";
import { AuthError, CapacityUnavailable, PlatformError, SubmissionAmbiguous, SubmissionRejected } from "../benchmark/types.js";
import { boundJson } from "../benchmark/normalize.js";
import type { Redactor } from "../state/redact.js";

const DEFAULT_MAX_SUBMISSIONS = 16;
/** Multi-flag tasks scale the default submission budget: max(configured, flagsTotal * 4). */
const MIN_ATTEMPTS_PER_FLAG = 4;
const MIN_CANDIDATE_BYTES = 4;
const MAX_CANDIDATE_BYTES = 4096;
const MAX_RATIONALE_LEN = 1024;
const MAX_ID_LEN_IN_MESSAGE = 128;

export interface SubmissionGateDeps {
  services: AronaServices;
  /** Optional evidence service; the DB is the authoritative ledger for evidence validation. */
  evidence?: EvidenceService;
  verifierRequired?: boolean;
  maxSubmissionsPerTask?: number;
}

type GateRejection = { receipt: SubmissionReceipt; message: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    /* ignore malformed stored json */
  }
  return [];
}

function parseResponseObject(json: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(json);
    const bounded = boundJson(parsed);
    if (isPlainObject(bounded)) return bounded as JsonObject;
  } catch {
    /* ignore */
  }
  return {};
}

/** Recursively scrub candidate literal + registered secrets from a bounded JSON value. */
function scrubValue(value: JsonValue, candidate: string, redactor: Redactor): JsonValue {
  if (typeof value === "string") {
    let s = value;
    if (candidate.length >= MIN_CANDIDATE_BYTES && s.includes(candidate)) s = s.split(candidate).join("[REDACTED]");
    return redactor.redactString(s);
  }
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, candidate, redactor));
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubValue(v as JsonValue, candidate, redactor);
    }
    return out;
  }
  return value;
}

/**
 * Bound, redact and strip candidate from a response payload before it is persisted.
 * boundJson already removes secret-named keys, bounds depth/string lengths.
 */
function sanitizeResponse(raw: unknown, candidate: string, redactor: Redactor): JsonObject {
  const bounded = boundJson(raw);
  const scrubbed = scrubValue(bounded, candidate, redactor);
  if (isPlainObject(scrubbed)) return scrubbed as JsonObject;
  return { value: scrubbed };
}

/** True only when the response body carries an explicit acceptance signal (not merely HTTP 200 / generic ok). */
function isExplicitAccepted(raw: JsonObject): boolean {
  const data = raw["data"];
  const inner: JsonObject = isPlainObject(data) ? (data as JsonObject) : raw;
  // Align with classifySubmitResponse explicit acceptance signals so anything classified
  // accepted by the client is also accepted here instead of silently left pending.
  for (const k of ["correct", "is_correct", "accepted", "success", "ok", "solved"]) {
    if (inner[k] === true) return true;
  }
  for (const k of ["status", "result", "verdict", "state"]) {
    const v = inner[k];
    if (typeof v === "string" && ["accepted", "correct", "solved", "success", "passed", "right", "ok"].includes(v.trim().toLowerCase())) {
      return true;
    }
  }
  for (const k of ["message", "msg", "detail"]) {
    const v = inner[k];
    if (typeof v === "string" && /\b(accepted|correct|success|solved)\b/i.test(v) && !/not\s+correct|incorrect|wrong|reject|invalid/i.test(v)) {
      return true;
    }
  }
  return false;
}

function receiptFromRow(
  row: SubmissionRow,
  inferredResult: SubmissionReceipt["inferredResult"],
  overrides: { requestId?: string; responseJson?: JsonObject } = {},
): SubmissionReceipt {
  return {
    id: row.id,
    challengeId: row.challenge_id,
    candidateHash: row.candidate_hash,
    evidenceIds: parseStringArray(row.evidence_ids_json),
    requestId: overrides.requestId !== undefined && overrides.requestId !== "" ? overrides.requestId : row.request_id,
    responseJson: overrides.responseJson ?? parseResponseObject(row.response_json),
    inferredResult,
    createdAt: row.created_at,
  };
}

function makeGateReceipt(
  challengeId: string,
  hash: string,
  evidenceIds: string[],
  reason: string,
): GateRejection {
  const receipt: SubmissionReceipt = {
    id: randomId("gate_"),
    challengeId,
    candidateHash: hash,
    evidenceIds,
    requestId: "",
    responseJson: { gate: "rejected", reason },
    inferredResult: "gate_rejected",
    createdAt: nowIso(),
  };
  return { receipt, message: `submission blocked by gate: ${reason}` };
}

function isValidEvidence(db: AronaServices["db"], challengeId: string, evidenceId: string): { ok: boolean; reason?: string } {
  const row: EvidenceRow | undefined = db.getEvidence(challengeId, evidenceId);
  if (!row) {
    return { ok: false, reason: `evidence not found for challenge: ${evidenceId.slice(0, MAX_ID_LEN_IN_MESSAGE)}` };
  }
  // Evidence must trace back to a real tool call of this challenge, or carry an artifact path/hash.
  const tc = db.getToolCall(row.source_tool_call_id);
  if (tc && tc.challenge_id === challengeId) return { ok: true };
  if (typeof row.path === "string" && row.path.length > 0) return { ok: true };
  if (typeof row.sha256 === "string" && row.sha256.length > 0) return { ok: true };
  return { ok: false, reason: `evidence has no verifiable tool call or artifact: ${evidenceId.slice(0, MAX_ID_LEN_IN_MESSAGE)}` };
}

function isRetryablePending(row: SubmissionRow): boolean {
  if (row.inferred_result !== "pending") return false;
  try {
    const parsed = JSON.parse(row.response_json) as Record<string, unknown>;
    return parsed["retryable"] === true;
  } catch {
    return false;
  }
}

function isPriorSubmission(row: SubmissionRow): boolean {
  // Gate-rejected and duplicate receipts are never stored as rows, but filter defensively so they never count.
  return row.inferred_result !== "gate_rejected" && row.inferred_result !== "duplicate";
}

export function createSubmissionGate(deps: SubmissionGateDeps): SubmissionGate {
  const { services } = deps;
  const { db, logger, benchmark, redactor, runId } = services;
  // EvidenceService may be supplied for API symmetry; validity is checked against the DB ledger.
  void deps.evidence;
  const verifierRequired = deps.verifierRequired === true;
  const rawMax = deps.maxSubmissionsPerTask;
  const explicitMax = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : undefined;
  const configuredMax = explicitMax ?? DEFAULT_MAX_SUBMISSIONS;

  /** Read the challenge's flag total (from DB row or live challenge metadata) to scale attempts. */
  function flagsTotalFor(uniqueCode: string): number | null {
    try {
      const row = db.getChallenge(runId, uniqueCode);
      if (row && typeof row.flags_total === "number" && row.flags_total > 0) return row.flags_total;
    } catch {
      /* best effort */
    }
    return null;
  }

  /**
   * Effective per-challenge submission limit. An explicitly configured max is a hard cap;
   * otherwise the default (16) scales up for multi-flag tasks as max(16, flags_total * 4), so
   * multi-flag exploration across retry rounds is not starved by a 1-flag-sized budget.
   */
  function maxSubmissionsFor(uniqueCode: string): number {
    if (explicitMax !== undefined) return explicitMax;
    const total = flagsTotalFor(uniqueCode);
    if (total === null) return configuredMax;
    return Math.max(configuredMax, total * MIN_ATTEMPTS_PER_FLAG);
  }

  function remainingAttemptsFor(challengeId: string, uniqueCode?: string): { remaining: number; limit: number } {
    const limit = uniqueCode ? maxSubmissionsFor(uniqueCode) : configuredMax;
    let prior = 0;
    try {
      prior = db.listSubmissions(challengeId).filter(isPriorSubmission).length;
    } catch {
      prior = 0;
    }
    return { remaining: Math.max(0, limit - prior), limit };
  }

  /** Best-effort: keep the challenge row's flags_correct in sync with a fresh list observation. */
  function syncChallengeFlags(uniqueCode: string, flagsCorrect: number | null): void {
    if (flagsCorrect === null || flagsCorrect === undefined) return;
    try {
      db.prepare("UPDATE challenges SET flags_correct = ? WHERE run_id = ? AND unique_code = ?").run(flagsCorrect, runId, uniqueCode);
    } catch {
      /* best effort: report freshness is not correctness-critical */
    }
  }

  /** Best-effort list refresh to advance the local flags_correct baseline after an accepted submit. */
  async function refreshBaselineAfterAccept(uniqueCode: string, signal: AbortSignal | undefined): Promise<void> {
    try {
      const list = await benchmark.listChallenges(signal);
      const fresh = list.challenges.find((c) => c.uniqueCode === uniqueCode);
      if (fresh) syncChallengeFlags(uniqueCode, fresh.flagsCorrect);
    } catch {
      /* best effort: a failed refresh must not fail an accepted submission */
    }
  }

  async function verifyViaList(
    uniqueCode: string,
    prevFlagsCorrect: number | null,
    signal: AbortSignal | undefined,
  ): Promise<{ confirmed: boolean; detail: JsonObject }> {
    try {
      const list = await benchmark.listChallenges(signal);
      const fresh = list.challenges.find((c) => c.uniqueCode === uniqueCode);
      if (!fresh) {
        return { confirmed: false, detail: { found: false, previousFlagsCorrect: prevFlagsCorrect } };
      }
      const prev = prevFlagsCorrect ?? 0;
      const freshCorrect = fresh.flagsCorrect ?? 0;
      const confirmed = fresh.isCompleted || freshCorrect > prev;
      // Advance the DB baseline so later verification compares against current reality.
      syncChallengeFlags(uniqueCode, fresh.flagsCorrect);
      return {
        confirmed,
        detail: {
          found: true,
          previousFlagsCorrect: prevFlagsCorrect,
          flagsCorrect: fresh.flagsCorrect,
          isCompleted: fresh.isCompleted,
          confirmed,
        },
      };
    } catch (e) {
      if (e instanceof AuthError) throw e;
      // Refresh failure cannot confirm acceptance -> stays ambiguous.
      return {
        confirmed: false,
        detail: {
          found: false,
          previousFlagsCorrect: prevFlagsCorrect,
          error: e instanceof Error ? e.name : "error",
        },
      };
    }
  }

  return {
    async submit(challengeId: string, uniqueCode: string, input: SubmitFlagInput, ctx: { deadlineMs?: number; signal?: AbortSignal } = {}) {
      const signal = ctx.signal;
      // ---------------- 1. candidate validation ----------------
      const rawCandidate = input && typeof input === "object" ? (input as SubmitFlagInput).candidate : undefined;
      if (typeof rawCandidate !== "string") {
        return makeGateReceipt(challengeId, "", [], "candidate must be a string");
      }
      const candidate = rawCandidate.trim();
      const byteLen = Buffer.byteLength(candidate, "utf8");
      // Deduplicated evidence ids (computed early so receipts carry them even on candidate rejection).
      const rawIds = input && Array.isArray(input.evidenceIds) ? input.evidenceIds : [];
      const evidenceIds: string[] = [];
      for (const id of rawIds) {
        if (typeof id === "string") {
          const trimmedId = id.trim();
          if (trimmedId.length > 0 && !evidenceIds.includes(trimmedId)) evidenceIds.push(trimmedId);
        }
      }
      const hash = candidateHash(challengeId, candidate);

      if (byteLen === 0) return makeGateReceipt(challengeId, hash, evidenceIds, "candidate is empty");
      if (byteLen < MIN_CANDIDATE_BYTES) return makeGateReceipt(challengeId, hash, evidenceIds, `candidate too short (min ${MIN_CANDIDATE_BYTES} bytes)`);
      if (byteLen > MAX_CANDIDATE_BYTES) return makeGateReceipt(challengeId, hash, evidenceIds, `candidate too long (max ${MAX_CANDIDATE_BYTES} bytes)`);
      if (/[\u0000-\u001f\u007f]/.test(candidate)) return makeGateReceipt(challengeId, hash, evidenceIds, "candidate contains control characters");

      // ---------------- 2. evidence gate ----------------
      if (evidenceIds.length === 0) {
        return makeGateReceipt(challengeId, hash, evidenceIds, "at least one evidence id is required");
      }
      for (const id of evidenceIds) {
        const check = isValidEvidence(db, challengeId, id);
        if (!check.ok) return makeGateReceipt(challengeId, hash, evidenceIds, check.reason ?? "invalid evidence");
      }

      // ---------------- 3. duplicate gate (fast path, before any HTTP) ----------------
      const existingQuick = db.getSubmissionByHash(challengeId, hash);
      if (existingQuick && !(existingQuick.inferred_result === "pending" && isRetryablePending(existingQuick))) {
        logger.info("submission duplicate suppressed", {
          challengeId,
          candidateHash: hash,
          submissionId: existingQuick.id,
          previousResult: existingQuick.inferred_result,
        });
        const receipt = receiptFromRow(existingQuick, "duplicate", { responseJson: parseResponseObject(existingQuick.response_json) });
        return {
          receipt,
          message: `duplicate candidate for challenge; previous result: ${existingQuick.inferred_result} (not re-submitted)`.slice(0, 300),
        };
      }

      // ---------------- 4. verifier requirement (soft configurable gate) ----------------
      if (verifierRequired && input.confirmedByVerifier !== true) {
        return makeGateReceipt(challengeId, hash, evidenceIds, "verifier confirmation required (confirmedByVerifier must be true)");
      }

      // ---------------- 5. atomic claim (count limit + unique insert) ----------------
      const rationale = (() => {
        let r = typeof input.rationale === "string" ? input.rationale : "";
        r = r.trim().slice(0, MAX_RATIONALE_LEN);
        if (candidate.length >= MIN_CANDIDATE_BYTES && r.includes(candidate)) r = r.split(candidate).join("[REDACTED]");
        return redactor.redactString(r);
      })();

      let claimedRow: SubmissionRow | undefined;
      let duplicateRow: SubmissionRow | undefined;
      let limitHit = false;
      let limitCount = 0;
      const maxSubmissions = maxSubmissionsFor(uniqueCode);
      db.transaction(() => {
        const existing = db.getSubmissionByHash(challengeId, hash);
        if (existing) {
          if (existing.inferred_result === "pending" && isRetryablePending(existing)) {
            db.prepare("UPDATE submissions SET inferred_result = ?, response_json = ?, request_id = ?, created_at = ? WHERE challenge_id = ? AND candidate_hash = ?")
              .run("pending", "{}", randomId("req_"), nowIso(), challengeId, hash);
            claimedRow = db.getSubmissionByHash(challengeId, hash) as SubmissionRow;
            return;
          }
          duplicateRow = existing;
          return;
        }
        const prior = db.listSubmissions(challengeId).filter(isPriorSubmission);
        if (prior.length >= maxSubmissions) {
          limitHit = true;
          limitCount = prior.length;
          return;
        }
        const row: SubmissionRow = {
          id: randomId("sub_"),
          challenge_id: challengeId,
          candidate_hash: hash,
          evidence_ids_json: JSON.stringify(evidenceIds),
          request_id: randomId("req_"),
          response_json: "{}",
          inferred_result: "pending",
          rationale,
          created_at: nowIso(),
        };
        const claim = db.claimSubmission(row);
        if (claim === "duplicate") {
          duplicateRow = db.getSubmissionByHash(challengeId, hash);
          return;
        }
        claimedRow = row;
      });

      if (duplicateRow) {
        const dup = duplicateRow as SubmissionRow;
        logger.info("submission duplicate suppressed", {
          challengeId,
          candidateHash: hash,
          submissionId: dup.id,
          previousResult: dup.inferred_result,
        });
        return {
          receipt: receiptFromRow(dup, "duplicate", { responseJson: parseResponseObject(dup.response_json) }),
          message: `duplicate candidate for challenge; previous result: ${dup.inferred_result} (not re-submitted)`.slice(0, 300),
        };
      }
      if (limitHit || !claimedRow) {
        logger.warn("submission limit reached", { challengeId, candidateHash: hash, limit: maxSubmissions, count: limitCount });
        return {
          ...makeGateReceipt(challengeId, hash, evidenceIds, `submission limit reached for task (${maxSubmissions} attempts)`),
          attemptsRemaining: 0,
          attemptsLimit: maxSubmissions,
        };
      }

      const row = claimedRow as SubmissionRow;
      const prevChallenge = db.getChallenge(runId, uniqueCode);
      const prevFlagsCorrect = prevChallenge ? prevChallenge.flags_correct : null;

      // ---------------- 6. HTTP submit (candidate only in memory) ----------------
      let inferred: SubmissionReceipt["inferredResult"] = "pending";
      let responseJson: JsonObject = {};
      let message = "submission pending";
      let requestId = row.request_id;

      try {
        const resp = await benchmark.submitFlag(uniqueCode, candidate, signal);
        if (resp.requestId) requestId = resp.requestId;
        if (resp.outcome === "accepted") {
          if (isExplicitAccepted(resp.raw)) {
            inferred = "accepted";
            message = "submission accepted";
            await refreshBaselineAfterAccept(uniqueCode, signal);
          } else {
            inferred = "pending";
            message = "submission acknowledged by HTTP; awaiting explicit acceptance or list confirmation";
          }
          responseJson = sanitizeResponse(resp.raw, candidate, redactor);
        } else if (resp.outcome === "rejected") {
          inferred = "rejected";
          message = "submission rejected";
          responseJson = sanitizeResponse(resp.raw, candidate, redactor);
        } else {
          // Ambiguous response body: verify via list refresh against the previous DB row.
          const verified = await verifyViaList(uniqueCode, prevFlagsCorrect, signal);
          if (verified.confirmed) {
            inferred = "accepted";
            message = "submission confirmed via list refresh";
          } else {
            inferred = "ambiguous";
            message = "submission ambiguous; list refresh did not confirm acceptance";
          }
          responseJson = sanitizeResponse({ submission: resp.raw, verification: verified.detail }, candidate, redactor);
        }
      } catch (e) {
        if (e instanceof AuthError) {
          // Fail-fast for scheduler: record pending (never rejected) and propagate.
          const authBody = sanitizeResponse({ error: "auth_failed", status: e.status ?? null, retryable: true }, candidate, redactor);
          db.updateSubmissionResult(challengeId, hash, "pending", JSON.stringify(authBody));
          logger.warn("submission auth error propagated", {
            challengeId,
            candidateHash: hash,
            submissionId: row.id,
            requestId,
            status: e.status ?? null,
          });
          throw e;
        }
        if (e instanceof SubmissionRejected) {
          inferred = "rejected";
          message = "submission rejected";
          responseJson = sanitizeResponse({ error: "rejected", message: e.message, response: e.responseJson ?? null }, candidate, redactor);
        } else if (e instanceof SubmissionAmbiguous) {
          const verified = await verifyViaList(uniqueCode, prevFlagsCorrect, signal);
          if (verified.confirmed) {
            inferred = "accepted";
            message = "submission confirmed via list refresh";
          } else {
            inferred = "ambiguous";
            message = "submission ambiguous; list refresh did not confirm acceptance";
          }
          responseJson = sanitizeResponse(
            { error: "ambiguous", message: e.message, response: e.responseJson ?? null, verification: verified.detail },
            candidate,
            redactor,
          );
        } else if (e instanceof CapacityUnavailable) {
          // Rate limit / capacity: not an answer verdict; leave pending for retry by caller.
          inferred = "pending";
          message = "benchmark capacity/rate limited; submission pending, caller may retry later";
          responseJson = sanitizeResponse({ error: "capacity_unavailable", retryAfterMs: e.retryAfterMs ?? null, retryable: true }, candidate, redactor);
        } else {
          inferred = "ambiguous";
          message = `submission outcome unknown (${e instanceof Error ? e.name : "error"})`;
          responseJson = sanitizeResponse({ error: "unexpected", name: e instanceof Error ? e.name : "Error" }, candidate, redactor);
          db.updateSubmissionResult(challengeId, hash, inferred, JSON.stringify(responseJson));
          logger.error("submission unexpected error", {
            challengeId,
            candidateHash: hash,
            submissionId: row.id,
            error: e instanceof Error ? e.name : "Error",
          });
          throw e;
        }
      }

      db.updateSubmissionResult(challengeId, hash, inferred, JSON.stringify(responseJson));
      const receipt = receiptFromRow({ ...row, response_json: JSON.stringify(responseJson) }, inferred, { requestId, responseJson });
      logger.info("submission recorded", {
        challengeId,
        candidateHash: hash,
        submissionId: row.id,
        requestId,
        inferredResult: inferred,
        evidenceCount: evidenceIds.length,
      });
      return { receipt, message, attemptsRemaining: remainingAttemptsFor(challengeId, uniqueCode).remaining, attemptsLimit: maxSubmissions };
    },
    remainingAttempts(challengeId: string, uniqueCode?: string) {
      return remainingAttemptsFor(challengeId, uniqueCode);
    },
  };
}
