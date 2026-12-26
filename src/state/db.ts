import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, existsSync, statSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";

/**
 * SQLite state store (node:sqlite, WAL mode).
 * Schema follows docs/ARCHITECTURE.md §8 with idempotent writes.
 */
export const SCHEMA_VERSION = 1;

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  config_summary_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS challenges (
  run_id TEXT NOT NULL,
  unique_code TEXT NOT NULL,
  raw_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'DISCOVERED',
  container_addr_json TEXT,
  flags_total INTEGER,
  flags_correct INTEGER,
  created_at TEXT NOT NULL,
  started_at TEXT,
  closed_at TEXT,
  error TEXT,
  PRIMARY KEY (run_id, unique_code)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  role TEXT NOT NULL,
  pi_session_path TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  turns INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_json TEXT NOT NULL DEFAULT '{}',
  handoff_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  parent_session TEXT NOT NULL,
  role TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  task_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'observed',
  source_evidence_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  source_tool_call_id TEXT NOT NULL,
  path TEXT,
  sha256 TEXT,
  snippet TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'observed',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  candidate_hash TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  request_id TEXT NOT NULL,
  response_json TEXT NOT NULL DEFAULT '{}',
  inferred_result TEXT NOT NULL DEFAULT 'pending',
  rationale TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (challenge_id, candidate_hash)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  kind TEXT NOT NULL DEFAULT 'artifact',
  created_at TEXT NOT NULL,
  retained INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  session_id TEXT,
  tool_name TEXT NOT NULL,
  args_summary TEXT NOT NULL DEFAULT '',
  result_summary TEXT NOT NULL DEFAULT '',
  artifact_path TEXT,
  sha256 TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_challenge ON evidence(challenge_id);
CREATE INDEX IF NOT EXISTS idx_submissions_challenge ON submissions(challenge_id);
CREATE INDEX IF NOT EXISTS idx_jobs_challenge ON jobs(challenge_id, status);
CREATE INDEX IF NOT EXISTS idx_tool_calls_challenge ON tool_calls(challenge_id, created_at);
`;

export interface RunRow {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  config_summary_json: string;
}

export interface ChallengeRow {
  run_id: string;
  unique_code: string;
  raw_json: string;
  status: string;
  container_addr_json: string | null;
  flags_total: number | null;
  flags_correct: number | null;
  created_at: string;
  started_at: string | null;
  closed_at: string | null;
  error: string | null;
}

export interface EvidenceRow {
  id: string;
  challenge_id: string;
  kind: string;
  source: string;
  source_tool_call_id: string;
  path: string | null;
  sha256: string | null;
  snippet: string;
  confidence: string;
  created_at: string;
}

export interface SubmissionRow {
  id: string;
  challenge_id: string;
  candidate_hash: string;
  evidence_ids_json: string;
  request_id: string;
  response_json: string;
  inferred_result: string;
  rationale: string;
  created_at: string;
}

export interface JobRow {
  id: string;
  challenge_id: string;
  parent_session: string;
  role: string;
  depth: number;
  task_text: string;
  status: string;
  result_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SessionRow {
  id: string;
  challenge_id: string;
  role: string;
  pi_session_path: string | null;
  status: string;
  turns: number;
  tokens_in: number;
  tokens_out: number;
  cost_json: string;
  handoff_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface ArtifactRow {
  id: string;
  challenge_id: string;
  path: string;
  size: number;
  sha256: string | null;
  kind: string;
  created_at: string;
  retained: number;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function randomId(prefix = ""): string {
  return `${prefix}${randomBytes(12).toString("hex")}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Candidate ledger key: sha256(challengeId + "\0" + normalizedCandidate). */
export function candidateHash(challengeId: string, normalizedCandidate: string): string {
  return sha256Hex(`${challengeId}\u0000${normalizedCandidate}`);
}

export class AronaDb {
  readonly db: DatabaseSync;
  readonly path: string;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.db = db;
  }

  /** Open (or create) the state database with WAL + migrations. */
  static open(path: string): AronaDb {
    if (path !== ":memory:") {
      const dir = dirname(path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    if (path !== ":memory:") {
      try {
        // Restrict DB file permissions to supervisor (0600) when newly created.
        const mode = statSync(path).mode & 0o777;
        if (mode !== 0o600) {
          chmodSync(path, 0o600);
        }
      } catch {
        /* best effort */
      }
    }
    const instance = new AronaDb(path, db);
    instance.#migrate();
    return instance;
  }

  #migrate(): void {
    this.db.exec(MIGRATION_V1);
    const rows = this.db.prepare("SELECT id FROM schema_migrations WHERE id = ?").all(SCHEMA_VERSION) as Array<{ id: number }>;
    if (rows.length === 0) {
      this.db
        .prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)")
        .run(SCHEMA_VERSION, "v1-initial", nowIso());
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  /** Run fn inside a write transaction, rolling back on throw. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  // ---------- runs ----------
  createRun(id: string, configSummary: object): RunRow {
    const ts = nowIso();
    this.db
      .prepare("INSERT INTO runs (id, started_at, status, config_summary_json) VALUES (?, ?, ?, ?)")
      .run(id, ts, "running", JSON.stringify(configSummary));
    return { id, started_at: ts, finished_at: null, status: "running", config_summary_json: JSON.stringify(configSummary) };
  }

  finishRun(id: string, status: string): void {
    this.db.prepare("UPDATE runs SET status = ?, finished_at = ? WHERE id = ?").run(status, nowIso(), id);
  }

  getRun(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
  }

  // ---------- challenges ----------
  /**
   * Insert or refresh a challenge row from a platform list observation.
   * `flags_correct` is monotonic: a stale snapshot (e.g. the initial list reused by a later
   * retry round, or a list refresh racing a submission-gate update) never lowers the accepted
   * baseline below a value already observed. `flags_total` prefers a known positive value.
   */
  upsertChallenge(runId: string, uniqueCode: string, raw: object, flagsTotal: number | null, flagsCorrect: number | null): void {
    this.db
      .prepare(
        `INSERT INTO challenges (run_id, unique_code, raw_json, status, flags_total, flags_correct, created_at)
         VALUES (?, ?, ?, 'DISCOVERED', ?, ?, ?)
         ON CONFLICT(run_id, unique_code) DO UPDATE SET raw_json = excluded.raw_json,
           flags_total = CASE
             WHEN excluded.flags_total IS NULL THEN challenges.flags_total
             WHEN challenges.flags_total IS NULL THEN excluded.flags_total
             WHEN excluded.flags_total > challenges.flags_total THEN excluded.flags_total
             ELSE challenges.flags_total END,
           flags_correct = CASE
             WHEN excluded.flags_correct IS NULL THEN challenges.flags_correct
             WHEN challenges.flags_correct IS NULL THEN excluded.flags_correct
             WHEN excluded.flags_correct > challenges.flags_correct THEN excluded.flags_correct
             ELSE challenges.flags_correct END`,
      )
      .run(runId, uniqueCode, JSON.stringify(raw), flagsTotal, flagsCorrect, nowIso());
  }

  getChallenge(runId: string, uniqueCode: string): ChallengeRow | undefined {
    return this.db
      .prepare("SELECT * FROM challenges WHERE run_id = ? AND unique_code = ?")
      .get(runId, uniqueCode) as unknown as ChallengeRow | undefined;
  }

  listChallenges(runId: string): ChallengeRow[] {
    return this.db.prepare("SELECT * FROM challenges WHERE run_id = ? ORDER BY created_at, unique_code").all(runId) as unknown as ChallengeRow[];
  }

  /**
   * Atomically transition DISCOVERED/CAPACITY_WAIT/FAILED_RETRYABLE -> STARTING.
   * Returns true only for the single caller that wins the slot.
   */
  claimChallengeForStart(runId: string, uniqueCode: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE challenges SET status = 'STARTING', started_at = COALESCE(started_at, ?)
         WHERE run_id = ? AND unique_code = ? AND status IN ('DISCOVERED','CAPACITY_WAIT','FAILED_RETRYABLE')`,
      )
      .run(nowIso(), runId, uniqueCode);
    return Number(res.changes) === 1;
  }

  updateChallengeStatus(runId: string, uniqueCode: string, status: string, patch: { addresses?: string[] | null; flagsCorrect?: number | null; error?: string | null; closedAt?: string | null } = {}): void {
    if (patch.addresses !== undefined) {
      this.db.prepare("UPDATE challenges SET status = ?, container_addr_json = ? WHERE run_id = ? AND unique_code = ?").run(status, patch.addresses === null ? null : JSON.stringify(patch.addresses), runId, uniqueCode);
    } else if (patch.flagsCorrect !== undefined) {
      this.db.prepare("UPDATE challenges SET status = ?, flags_correct = ? WHERE run_id = ? AND unique_code = ?").run(status, patch.flagsCorrect, runId, uniqueCode);
    } else if (patch.error !== undefined) {
      this.db.prepare("UPDATE challenges SET status = ?, error = ? WHERE run_id = ? AND unique_code = ?").run(status, patch.error, runId, uniqueCode);
    } else if (patch.closedAt !== undefined) {
      this.db.prepare("UPDATE challenges SET status = ?, closed_at = ? WHERE run_id = ? AND unique_code = ?").run(status, patch.closedAt, runId, uniqueCode);
    } else {
      this.db.prepare("UPDATE challenges SET status = ? WHERE run_id = ? AND unique_code = ?").run(status, runId, uniqueCode);
    }
  }

  countActiveChallenges(runId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM challenges WHERE run_id = ? AND status IN ('STARTING','ACTIVE','SUBMITTING')")
      .get(runId) as unknown as { n: number };
    return Number(row.n);
  }

  // ---------- evidence ----------
  insertEvidence(rec: EvidenceRow): EvidenceRow {
    this.db
      .prepare(
        `INSERT INTO evidence (id, challenge_id, kind, source, source_tool_call_id, path, sha256, snippet, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.challenge_id, rec.kind, rec.source, rec.source_tool_call_id, rec.path, rec.sha256, rec.snippet, rec.confidence, rec.created_at);
    return rec;
  }

  findEvidenceByFingerprint(challengeId: string, sha256: string, sourceToolCallId: string): EvidenceRow | undefined {
    return this.db
      .prepare("SELECT * FROM evidence WHERE challenge_id = ? AND sha256 = ? AND source_tool_call_id = ?")
      .get(challengeId, sha256, sourceToolCallId) as unknown as EvidenceRow | undefined;
  }

  getEvidence(challengeId: string, id: string): EvidenceRow | undefined {
    return this.db.prepare("SELECT * FROM evidence WHERE challenge_id = ? AND id = ?").get(challengeId, id) as unknown as EvidenceRow | undefined;
  }

  listEvidence(challengeId: string): EvidenceRow[] {
    return this.db.prepare("SELECT * FROM evidence WHERE challenge_id = ? ORDER BY created_at, id").all(challengeId) as unknown as EvidenceRow[];
  }

  // ---------- submissions ----------
  getSubmissionByHash(challengeId: string, hash: string): SubmissionRow | undefined {
    return this.db
      .prepare("SELECT * FROM submissions WHERE challenge_id = ? AND candidate_hash = ?")
      .get(challengeId, hash) as unknown as SubmissionRow | undefined;
  }

  listSubmissions(challengeId: string): SubmissionRow[] {
    return this.db.prepare("SELECT * FROM submissions WHERE challenge_id = ? ORDER BY created_at, id").all(challengeId) as unknown as SubmissionRow[];
  }

  /**
   * Claim submission slot atomically. Returns "claimed" only once per (challenge, hash);
   * "duplicate" when a prior row exists.
   */
  claimSubmission(rec: SubmissionRow): "claimed" | "duplicate" {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO submissions (id, challenge_id, candidate_hash, evidence_ids_json, request_id, response_json, inferred_result, rationale, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.challenge_id, rec.candidate_hash, rec.evidence_ids_json, rec.request_id, rec.response_json, rec.inferred_result, rec.rationale, rec.created_at);
    return Number(result.changes) === 1 ? "claimed" : "duplicate";
  }

  updateSubmissionResult(challengeId: string, hash: string, inferredResult: string, responseJson: string): void {
    this.db
      .prepare("UPDATE submissions SET inferred_result = ?, response_json = ? WHERE challenge_id = ? AND candidate_hash = ?")
      .run(inferredResult, responseJson, challengeId, hash);
  }

  // ---------- jobs ----------
  createJob(job: JobRow): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id, challenge_id, parent_session, role, depth, task_text, status, result_json, error, created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(job.id, job.challenge_id, job.parent_session, job.role, job.depth, job.task_text, job.status, job.result_json, job.error, job.created_at, job.started_at, job.finished_at);
  }

  updateJob(id: string, patch: { status: string; resultJson?: string | null; error?: string | null; startedAt?: string | null; finishedAt?: string | null }): void {
    const current = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as unknown as JobRow | undefined;
    if (!current) return;
    this.db
      .prepare("UPDATE jobs SET status = ?, result_json = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?")
      .run(
        patch.status,
        patch.resultJson !== undefined ? patch.resultJson : current.result_json,
        patch.error !== undefined ? patch.error : current.error,
        patch.startedAt !== undefined ? patch.startedAt : current.started_at,
        patch.finishedAt !== undefined ? patch.finishedAt : current.finished_at,
        id,
      );
  }

  getJob(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as unknown as JobRow | undefined;
  }

  countActiveJobs(challengeId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE challenge_id = ? AND status IN ('queued','running')")
      .get(challengeId) as unknown as { n: number };
    return Number(row.n);
  }

  listJobs(challengeId: string): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE challenge_id = ? ORDER BY created_at").all(challengeId) as unknown as JobRow[];
  }

  // ---------- sessions ----------
  createSession(rec: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, challenge_id, role, pi_session_path, status, turns, tokens_in, tokens_out, cost_json, handoff_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.challenge_id, rec.role, rec.pi_session_path, rec.status, rec.turns, rec.tokens_in, rec.tokens_out, rec.cost_json, rec.handoff_json, rec.created_at, rec.updated_at);
  }

  updateSessionUsage(id: string, usage: { turns?: number; tokensIn?: number; tokensOut?: number; status?: string; handoffJson?: string | null }): void {
    const cur = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as SessionRow | undefined;
    if (!cur) return;
    this.db
      .prepare("UPDATE sessions SET turns = ?, tokens_in = ?, tokens_out = ?, status = ?, handoff_json = ?, updated_at = ? WHERE id = ?")
      .run(
        usage.turns !== undefined ? usage.turns : cur.turns,
        usage.tokensIn !== undefined ? usage.tokensIn : cur.tokens_in,
        usage.tokensOut !== undefined ? usage.tokensOut : cur.tokens_out,
        usage.status ?? cur.status,
        usage.handoffJson !== undefined ? usage.handoffJson : cur.handoff_json,
        nowIso(),
        id,
      );
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as SessionRow | undefined;
  }

  // ---------- artifacts ----------
  upsertArtifact(row: ArtifactRow): void {
    this.db
      .prepare(
        `INSERT INTO artifacts (id, challenge_id, path, size, sha256, kind, created_at, retained)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.challenge_id, row.path, row.size, row.sha256, row.kind, row.created_at, row.retained);
  }

  listArtifacts(challengeId: string): ArtifactRow[] {
    return this.db.prepare("SELECT * FROM artifacts WHERE challenge_id = ? ORDER BY created_at").all(challengeId) as unknown as ArtifactRow[];
  }

  listArtifactsByKind(kind: string): ArtifactRow[] {
    return this.db.prepare("SELECT * FROM artifacts WHERE kind = ? ORDER BY created_at").all(kind) as unknown as ArtifactRow[];
  }

  deleteArtifact(id: string): void {
    this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }

  // ---------- tool calls ----------
  insertToolCall(rec: { id: string; challenge_id: string; session_id: string | null; tool_name: string; args_summary: string; result_summary: string; artifact_path: string | null; sha256: string | null; created_at: string }): void {
    this.db
      .prepare(
        `INSERT INTO tool_calls (id, challenge_id, session_id, tool_name, args_summary, result_summary, artifact_path, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.challenge_id, rec.session_id, rec.tool_name, rec.args_summary, rec.result_summary, rec.artifact_path, rec.sha256, rec.created_at);
  }

  getToolCall(id: string): { id: string; challenge_id: string; artifact_path: string | null; sha256: string | null } | undefined {
    return this.db.prepare("SELECT id, challenge_id, artifact_path, sha256 FROM tool_calls WHERE id = ?").get(id) as unknown as
      | { id: string; challenge_id: string; artifact_path: string | null; sha256: string | null }
      | undefined;
  }

  /** Raw statement helper for tests/inspection. */
  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }
}
