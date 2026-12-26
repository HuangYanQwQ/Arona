import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AronaDb, candidateHash, randomId } from "../../src/state/db.js";

describe("AronaDb", () => {
  let dir: string;
  let db: AronaDb;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "arona-db-"));
    db = AronaDb.open(join(dir, "state.sqlite"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates schema and migrates once", () => {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    const names = rows.map((r) => r.name);
    for (const t of ["runs", "challenges", "sessions", "jobs", "facts", "evidence", "submissions", "artifacts"]) {
      expect(names).toContain(t);
    }
    db.close();
    const db2 = AronaDb.open(join(dir, "state.sqlite"));
    const count = db2.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number };
    expect(Number(count.n)).toBe(1);
    db2.close();
    db = AronaDb.open(join(dir, "state.sqlite"));
  });

  it("claims a challenge exactly once atomically", () => {
    db.createRun("run1", {});
    db.upsertChallenge("run1", "c1", { unique_code: "c1" }, 1, 0);
    expect(db.claimChallengeForStart("run1", "c1")).toBe(true);
    expect(db.claimChallengeForStart("run1", "c1")).toBe(false);
    expect(db.getChallenge("run1", "c1")?.status).toBe("STARTING");
  });

  it("deduplicates submissions by candidate hash", () => {
    const h = candidateHash("c1", "flag{abc}");
    const rec = {
      id: randomId("sub-"),
      challenge_id: "c1",
      candidate_hash: h,
      evidence_ids_json: "[]",
      request_id: "req1",
      response_json: "{}",
      inferred_result: "pending",
      rationale: "test",
      created_at: new Date().toISOString(),
    };
    expect(db.claimSubmission(rec)).toBe("claimed");
    expect(db.claimSubmission({ ...rec, id: randomId("sub-") })).toBe("duplicate");
    expect(db.getSubmissionByHash("c1", h)?.request_id).toBe("req1");
  });

  it("rolls back failed transactions", () => {
    db.createRun("run1", {});
    expect(() =>
      db.transaction(() => {
        db.upsertChallenge("run1", "c2", {}, 1, 0);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.getChallenge("run1", "c2")).toBeUndefined();
  });

  it("upsertChallenge keeps flags_correct/flags_total monotonic across stale list snapshots", () => {
    db.createRun("run1", {});
    db.upsertChallenge("run1", "c1", { unique_code: "c1" }, 4, 2);
    // A later retry round re-upserts the initial snapshot (flagsCorrect=0): must not regress.
    db.upsertChallenge("run1", "c1", { unique_code: "c1", refreshed: true }, 4, 0);
    expect(db.getChallenge("run1", "c1")!.flags_correct).toBe(2);
    // A fresher observation advances the baseline; null values never erase known counts.
    db.upsertChallenge("run1", "c1", { unique_code: "c1", refreshed: true }, 4, 3);
    expect(db.getChallenge("run1", "c1")!.flags_correct).toBe(3);
    // raw_json is refreshed from the latest observation.
    expect(db.getChallenge("run1", "c1")!.raw_json).toContain("refreshed");
    db.upsertChallenge("run1", "c1", {}, null, null);
    expect(db.getChallenge("run1", "c1")!.flags_total).toBe(4);
    expect(db.getChallenge("run1", "c1")!.flags_correct).toBe(3);
  });
});
