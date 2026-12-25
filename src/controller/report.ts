/**
 * Run report builder (no secrets, bounded JSON, 0600 on disk).
 */
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { AronaDb } from "../state/db.js";
import type { JsonObject, JsonValue } from "../types.js";
import { boundJson } from "../benchmark/normalize.js";
import { defaultRedactor } from "../state/redact.js";

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    /* ignore */
  }
  return [];
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function countBy(rows: Array<{ k: string }>): JsonObject {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.k] = (out[r.k] ?? 0) + 1;
  return out;
}

function toJsonValue(value: unknown): JsonValue {
  const bounded = boundJson(value);
  return bounded === undefined ? null : bounded;
}

/**
 * Aggregate run/challenge/submission/evidence/artifact/session/job state into a report.
 * `runId` scopes the run row and challenges; child tables have no run_id column, so the
 * whole state DB is aggregated (one DB per state dir / run in practice).
 * Never includes candidate plaintext or auth material; final pass goes through the redactor.
 */
export function buildRunReport(db: AronaDb, runId: string, extra?: JsonObject): JsonObject {
  const run = db.getRun(runId);
  const challengeRows = db.listChallenges(runId);
  const allSubmissions = db.prepare("SELECT * FROM submissions ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;
  const allEvidence = db.prepare("SELECT * FROM evidence ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;
  const allArtifacts = db.prepare("SELECT * FROM artifacts ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;
  const allSessions = db.prepare("SELECT * FROM sessions ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;
  const allJobs = db.prepare("SELECT * FROM jobs ORDER BY created_at, id").all() as unknown as Array<Record<string, unknown>>;

  const challenges: JsonObject[] = challengeRows.map((c) => ({
    uniqueCode: c.unique_code,
    status: c.status,
    flagsTotal: c.flags_total,
    flagsCorrect: c.flags_correct,
    startedAt: c.started_at,
    closedAt: c.closed_at,
    error: c.error,
  }));

  const submissions: JsonObject[] = allSubmissions.map((s) => ({
    id: String(s["id"] ?? ""),
    challengeId: String(s["challenge_id"] ?? ""),
    candidateHash: String(s["candidate_hash"] ?? ""),
    evidenceIds: parseStringArray(String(s["evidence_ids_json"] ?? "[]")),
    requestId: String(s["request_id"] ?? ""),
    inferredResult: String(s["inferred_result"] ?? "unknown"),
    createdAt: String(s["created_at"] ?? ""),
    response: toJsonValue(safeParse(String(s["response_json"] ?? "{}"))),
    rationale: String(s["rationale"] ?? ""),
  }));

  const evidence: JsonObject[] = allEvidence.map((e) => ({
    id: String(e["id"] ?? ""),
    challengeId: String(e["challenge_id"] ?? ""),
    kind: String(e["kind"] ?? "unknown"),
    source: String(e["source"] ?? ""),
    sourceToolCallId: String(e["source_tool_call_id"] ?? ""),
    sha256: (e["sha256"] as string | null) ?? null,
    confidence: String(e["confidence"] ?? "observed"),
    createdAt: String(e["created_at"] ?? ""),
  }));

  const artifacts: JsonObject[] = allArtifacts.map((a) => ({
    id: String(a["id"] ?? ""),
    challengeId: String(a["challenge_id"] ?? ""),
    path: String(a["path"] ?? ""),
    size: Number(a["size"] ?? 0),
    sha256: (a["sha256"] as string | null) ?? null,
    kind: String(a["kind"] ?? "artifact"),
    retained: Number(a["retained"] ?? 1) === 1,
  }));
  const artifactBytes = allArtifacts.reduce((sum, a) => sum + Number(a["size"] ?? 0), 0);

  const report: JsonObject = {
    run: {
      id: run?.id ?? runId,
      status: run?.status ?? "unknown",
      startedAt: run?.started_at ?? null,
      finishedAt: run?.finished_at ?? null,
    },
    generatedAt: new Date().toISOString(),
    counts: {
      challenges: challengeRows.length,
      challengesByStatus: countBy(challengeRows.map((c) => ({ k: c.status }))),
      submissions: allSubmissions.length,
      submissionsByResult: countBy(allSubmissions.map((s) => ({ k: String(s["inferred_result"] ?? "unknown") }))),
      evidence: allEvidence.length,
      evidenceByKind: countBy(allEvidence.map((e) => ({ k: String(e["kind"] ?? "unknown") }))),
      artifacts: allArtifacts.length,
      artifactBytes,
      sessions: allSessions.length,
      jobs: allJobs.length,
      jobsByStatus: countBy(allJobs.map((j) => ({ k: String(j["status"] ?? "unknown") }))),
    },
    challenges,
    submissions,
    evidence,
    artifacts,
    ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}),
  };

  // boundJson strips secret-named keys, bounds depth/strings; redactor scrubs any registered secrets.
  const bounded = boundJson(report);
  const scrubbed = defaultRedactor.redactValue(bounded);
  if (scrubbed === null || typeof scrubbed !== "object" || Array.isArray(scrubbed)) {
    return { run: { id: runId }, counts: {} };
  }
  return scrubbed as JsonObject;
}

/** Write report JSON to `path` with 0600 (dirs created with 0700). */
export function writeRunReport(report: JsonObject, path: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(boundJson(report), null, 2) + "\n";
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}
