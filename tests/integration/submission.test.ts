/**
 * Full integration coverage for createSubmissionGate with the local mock benchmark server
 * and a real AronaDb on disk (mkdtemp).
 *
 * Verifies: accepted submit, duplicate no second POST, evidence gate rejections (missing/foreign/
 * unlinked), candidate validation, rejected recording, ambiguous verification via list refresh
 * (flagsCorrect increment -> accepted; unchanged -> ambiguous), max submissions limit,
 * candidate never written to DB/log bytes, AuthError propagation, verifier gate, redaction,
 * report build/write.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import { loadConfig, type Env } from "../../src/config.js";
import { Logger, type LogRecord } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { AronaDb, candidateHash } from "../../src/state/db.js";
import { createSubmissionGate } from "../../src/controller/submission.js";
import { buildRunReport, writeRunReport } from "../../src/controller/report.js";
import { AuthError } from "../../src/benchmark/types.js";
import type { AronaServices } from "../../src/contracts.js";
import { MockBenchmarkServer, createMockBenchmarkServer, type MockBenchmarkOptions } from "../mock/benchmark-server.js";
import { FAKE_FLAG_ALPHA, FAKE_FLAG_BETA, FIXTURE_TOKEN } from "../mock/benchmark-fixture.js";

const cleanupDirs: string[] = [];
const servers: MockBenchmarkServer[] = [];
const dbs: AronaDb[] = [];

afterEach(async () => {
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (cleanupDirs.length > 0) {
    try {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const RUN_ID = "run-sub-test";
const CHAL_ID = "chal-internal-0001";
const OTHER_CHAL_ID = "chal-internal-0002";
const CODE = "CHAL-001";
const OTHER_CODE = "CHAL-002";

interface Ctx {
  srv: MockBenchmarkServer;
  db: AronaDb;
  stateDir: string;
  dbPath: string;
  services: AronaServices;
  logs: LogRecord[];
  benchmark: BenchmarkClient;
  makeGate: (opts?: { verifierRequired?: boolean; maxSubmissionsPerTask?: number }) => ReturnType<typeof createSubmissionGate>;
}

async function setup(opts: MockBenchmarkOptions = {}, envOverrides: Env = {}, clientTokenOverride?: string): Promise<Ctx> {
  const root = mkdtempSync(join(tmpdir(), "arona-subint-"));
  cleanupDirs.push(root);
  const stateDir = join(root, "state");
  const workspaceDir = join(root, "work");
  const srv = await createMockBenchmarkServer({
    token: FIXTURE_TOKEN,
    challenges: [
      { unique_code: CODE, name: "Mock lab", is_completed: false, flag_count: 1, correct_flag_count: 0, container_status: "running" },
      { unique_code: OTHER_CODE, is_completed: false, flag_count: 1, correct_flag_count: 0, container_status: "running" },
    ],
    ...opts,
  });
  servers.push(srv);

  const redactor = new Redactor();
  const env: Env = {
    BENCHMARK_BASE_URL: srv.url,
    BENCHMARK_TOKEN: FIXTURE_TOKEN,
    LLM_API_BASE: "http://127.0.0.1:9/v1",
    LLM_API_KEY: "fake-llm-key-0123456789abcdef",
    LLM_MODEL: "fake-model",
    ARONA_STATE_DIR: stateDir,
    ARONA_WORKSPACE_DIR: workspaceDir,
    ARONA_RUN_TIMEOUT_SECONDS: "120",
    ARONA_LOG_LEVEL: "debug",
    ...envOverrides,
  };
  const config = loadConfig(env, redactor);
  const logs: LogRecord[] = [];
  const logger = new Logger({ level: "debug", redactor, sink: (rec) => logs.push(rec) });
  const dbPath = join(stateDir, "state.db");
  const db = AronaDb.open(dbPath);
  dbs.push(db);
  db.createRun(RUN_ID, { apiPrefix: "/openapi/v1" });
  db.upsertChallenge(RUN_ID, CODE, { unique_code: CODE }, 1, 0);
  db.upsertChallenge(RUN_ID, OTHER_CODE, { unique_code: OTHER_CODE }, 1, 0);

  const benchmark = new BenchmarkClient({
    baseUrl: config.benchmark.baseUrl,
    token: clientTokenOverride ? (await import("../../src/state/redact.js")).SecretString.fromEnvValue(clientTokenOverride, "BENCHMARK_TOKEN") : config.benchmark.token,
    apiPrefix: config.benchmark.apiPrefix,
    requestTimeoutMs: 5_000,
    retryBaseMs: 1,
    maxRetries: 0,
    random: () => 0,
    sleep: async () => {},
  });

  const services: AronaServices = { config, db, logger, redactor, benchmark, runId: RUN_ID };
  return {
    srv,
    db,
    stateDir,
    dbPath,
    services,
    logs,
    benchmark,
    makeGate: (gateOpts = {}) => createSubmissionGate({ services, ...gateOpts }),
  };
}

function addEvidence(ctx: Ctx, id: string, challengeId: string, opts: { withToolCall?: boolean; artifactPath?: string; sha256?: string; toolCallChallenge?: string } = {}): void {
  const { withToolCall = true, artifactPath, sha256, toolCallChallenge } = opts;
  const toolCallId = `tc-${id}`;
  if (withToolCall) {
    ctx.db.insertToolCall({
      id: toolCallId,
      challenge_id: toolCallChallenge ?? challengeId,
      session_id: "sess-1",
      tool_name: "arona_bash",
      args_summary: "echo fake",
      result_summary: "flag candidate output",
      artifact_path: artifactPath ?? null,
      sha256: sha256 ?? null,
      created_at: new Date().toISOString(),
    });
  }
  ctx.db.insertEvidence({
    id,
    challenge_id: challengeId,
    kind: "command_output",
    source: "arona_bash",
    source_tool_call_id: toolCallId,
    path: artifactPath ?? null,
    sha256: sha256 ?? null,
    snippet: "evidence snippet (fake)",
    confidence: "observed",
    created_at: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------- accepted + duplicate

describe("SubmissionGate happy path", () => {
  it("accepts a valid submission, calls submit once, persists the receipt and bounded response", async () => {
    const ctx = await setup({ submitMode: "explicit-accepted" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    addEvidence(ctx, "ev-2", CHAL_ID);
    const gate = ctx.makeGate();

    const res = await gate.submit(CHAL_ID, CODE, { candidate: `  ${FAKE_FLAG_ALPHA}  `, evidenceIds: ["ev-1", "ev-1", "ev-2"], rationale: "echoed flag from mock lab" }, {});
    expect(res.receipt.inferredResult).toBe("accepted");
    expect(res.receipt.challengeId).toBe(CHAL_ID);
    expect(res.receipt.candidateHash).toBe(candidateHash(CHAL_ID, FAKE_FLAG_ALPHA)); // trimmed before hashing
    expect(res.receipt.evidenceIds).toEqual(["ev-1", "ev-2"]); // deduplicated
    expect(res.receipt.requestId).toBe("mock-req-1");
    expect(res.receipt.id).toMatch(/^sub_/);
    expect(res.message).toMatch(/accepted/i);
    expect(res.receipt.responseJson["correct"]).toBe(true);

    // Request assertions: exactly one POST, exact path/body/headers.
    expect(ctx.srv.submitRequests).toHaveLength(1);
    const req = ctx.srv.submitRequests[0]!;
    expect(req.path).toBe("/openapi/v1/challenges/submit");
    expect(req.json).toEqual({ unique_code: CODE, flag: FAKE_FLAG_ALPHA });
    expect(req.headers["benchmark_token"]).toBe(FIXTURE_TOKEN);
    expect(req.headers["content-type"]).toBe("application/json");

    // DB row matches receipt; candidate plaintext absent.
    const rows = ctx.db.listSubmissions(CHAL_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(res.receipt.id);
    expect(rows[0]!.inferred_result).toBe("accepted");
    expect(rows[0]!.candidate_hash).toBe(candidateHash(CHAL_ID, FAKE_FLAG_ALPHA));
    expect(rows[0]!.evidence_ids_json).toBe(JSON.stringify(["ev-1", "ev-2"]));
    expect(rows[0]!.response_json).not.toContain(FAKE_FLAG_ALPHA);
  });

  it("returns a duplicate receipt for an already-seen candidate without a second POST", async () => {
    const ctx = await setup({ submitMode: "explicit-accepted" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const input = { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "first" };

    const first = await gate.submit(CHAL_ID, CODE, input, {});
    expect(first.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(1);

    const second = await gate.submit(CHAL_ID, CODE, input, {});
    expect(second.receipt.inferredResult).toBe("duplicate");
    expect(second.receipt.id).toBe(first.receipt.id); // existing receipt returned
    expect(second.receipt.candidateHash).toBe(first.receipt.candidateHash);
    expect(second.message).toMatch(/duplicate/i);
    expect(ctx.srv.submitRequests).toHaveLength(1); // NO second POST

    // Same candidate with different surrounding whitespace is the same normalized candidate.
    const third = await gate.submit(CHAL_ID, CODE, { ...input, candidate: `\t${FAKE_FLAG_ALPHA}\n` }, {});
    expect(third.receipt.inferredResult).toBe("duplicate");
    expect(ctx.srv.submitRequests).toHaveLength(1);
  });

  it("two concurrent submits for the same candidate result in exactly one POST", async () => {
    const ctx = await setup({ submitMode: "explicit-accepted", });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const input = { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "concurrent" };
    const [a, b] = await Promise.all([gate.submit(CHAL_ID, CODE, input, {}), gate.submit(CHAL_ID, CODE, input, {})]);
    const results = [a.receipt.inferredResult, b.receipt.inferredResult].sort();
    expect(ctx.srv.submitRequests).toHaveLength(1);
    expect(results).toEqual(["accepted", "duplicate"]);
  });

  it("treats explicit boolean success (ok:true) as accepted, consistent with the client classifier", async () => {
    const ctx = await setup({ submitMode: "accepted-implicit" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "implicit" }, {});
    // Explicit boolean success flags ({ok:true}, {success:true}) are classified accepted by
    // classifySubmitResponse; the gate must agree rather than leaving the receipt pending.
    expect(res.receipt.inferredResult).toBe("accepted");
    expect(ctx.db.listSubmissions(CHAL_ID)[0]!.inferred_result).toBe("accepted");
  });
});

// ---------------------------------------------------------------------------- candidate validation

describe("SubmissionGate candidate validation", () => {
  async function expectGateRejected(ctx: Ctx, candidate: unknown, pattern: RegExp): Promise<void> {
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: candidate as string, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("gate_rejected");
    expect(res.message).toMatch(pattern);
    expect(res.receipt.id).toMatch(/^gate_/);
    expect(ctx.srv.submitRequests).toHaveLength(0);
    expect(ctx.db.listSubmissions(CHAL_ID)).toHaveLength(0);
  }

  it("rejects empty, too-short, too-long, non-string, and control-character candidates", async () => {
    const ctx = await setup();
    addEvidence(ctx, "ev-1", CHAL_ID);
    await expectGateRejected(ctx, "", /empty/i);
    await expectGateRejected(ctx, "   ", /empty/i);
    await expectGateRejected(ctx, "abc", /too short/i);
    await expectGateRejected(ctx, "flag{ok}\u0000trailing", /control/i);
    await expectGateRejected(ctx, "flag{ok}\u0007bell", /control/i);
    await expectGateRejected(ctx, "flag{ok}\u001bx", /control/i);
    await expectGateRejected(ctx, "x".repeat(4097), /too long/i);
    await expectGateRejected(ctx, 12345, /string/i);
    await expectGateRejected(ctx, undefined, /string/i);
  });

  it("accepts candidates at the 4-byte and 4096-byte boundaries", async () => {
    const ctx = await setup({ submitModes: ["explicit-accepted", "explicit-accepted"] });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const min = await gate.submit(CHAL_ID, CODE, { candidate: "abcd", evidenceIds: ["ev-1"], rationale: "min" }, {});
    expect(min.receipt.inferredResult).toBe("accepted");
    const maxCand = "z".repeat(4096);
    const max = await gate.submit(CHAL_ID, CODE, { candidate: maxCand, evidenceIds: ["ev-1"], rationale: "max" }, {});
    expect(max.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------- evidence gate

describe("SubmissionGate evidence gate", () => {
  it("rejects when no evidenceIds are supplied", async () => {
    const ctx = await setup();
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: [], rationale: "none" }, {});
    expect(res.receipt.inferredResult).toBe("gate_rejected");
    expect(res.message).toMatch(/at least one evidence/i);
    expect(ctx.srv.submitRequests).toHaveLength(0);
  });

  it("rejects missing evidence and evidence belonging to a foreign challenge", async () => {
    const ctx = await setup();
    addEvidence(ctx, "ev-foreign", OTHER_CHAL_ID);
    // Evidence exists under the other challenge only.
    const gate = ctx.makeGate();

    const missing = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-does-not-exist"], rationale: "x" }, {});
    expect(missing.receipt.inferredResult).toBe("gate_rejected");
    expect(missing.message).toMatch(/not found/i);

    const foreign = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-foreign"], rationale: "x" }, {});
    expect(foreign.receipt.inferredResult).toBe("gate_rejected");
    expect(foreign.message).toMatch(/not found/i);
    expect(ctx.srv.submitRequests).toHaveLength(0);
    expect(ctx.db.listSubmissions(CHAL_ID)).toHaveLength(0);
  });

  it("rejects evidence whose source tool call belongs to another challenge and has no artifact", async () => {
    const ctx = await setup();
    // Evidence row is filed under CHAL_ID but its tool call is filed under OTHER_CHAL_ID (forged link).
    addEvidence(ctx, "ev-mislinked", CHAL_ID, { toolCallChallenge: OTHER_CHAL_ID });
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-mislinked"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("gate_rejected");
    expect(res.message).toMatch(/no verifiable tool call|artifact/i);
    expect(ctx.srv.submitRequests).toHaveLength(0);
  });

  it("accepts evidence without a tool call row when it carries an artifact path or sha256", async () => {
    const ctx = await setup({ submitModes: ["explicit-accepted", "explicit-accepted"] });
    addEvidence(ctx, "ev-path", CHAL_ID, { withToolCall: false, artifactPath: "artifacts/output.txt" });
    addEvidence(ctx, "ev-sha", CHAL_ID, { withToolCall: false, sha256: "a".repeat(64) });
    const gate = ctx.makeGate();
    const r1 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{artifact-path}", evidenceIds: ["ev-path"], rationale: "x" }, {});
    expect(r1.receipt.inferredResult).toBe("accepted");
    const r2 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{artifact-sha}", evidenceIds: ["ev-sha"], rationale: "x" }, {});
    expect(r2.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });

  it("rejects when any evidence id in the list is invalid (all must be valid)", async () => {
    const ctx = await setup();
    addEvidence(ctx, "ev-good", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-good", "ev-bad"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("gate_rejected");
    expect(ctx.srv.submitRequests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------- verifier gate

describe("SubmissionGate verifier requirement", () => {
  it("is a soft requirement, disabled by default", async () => {
    const ctx = await setup();
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "no verifier" }, {});
    expect(res.receipt.inferredResult).toBe("accepted");
  });

  it("requires confirmedByVerifier === true when verifierRequired is enabled", async () => {
    const ctx = await setup({ submitModes: ["explicit-accepted", "explicit-accepted"] });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate({ verifierRequired: true });

    const blocked = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(blocked.receipt.inferredResult).toBe("gate_rejected");
    expect(blocked.message).toMatch(/verifier/i);
    expect(ctx.srv.submitRequests).toHaveLength(0);

    const truthyButNotTrue = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x", confirmedByVerifier: "yes" as unknown as boolean }, {});
    expect(truthyButNotTrue.receipt.inferredResult).toBe("gate_rejected");

    const allowed = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x", confirmedByVerifier: true }, {});
    expect(allowed.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------- rejected / ambiguous / capacity / auth

describe("SubmissionGate outcome handling", () => {
  it("records an explicit rejection with reason and never re-POSTs the same candidate", async () => {
    const ctx = await setup({ submitMode: "rejected" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: "flag{wrong-guess}", evidenceIds: ["ev-1"], rationale: "guess" }, {});
    expect(res.receipt.inferredResult).toBe("rejected");
    expect(res.message).toMatch(/rejected/i);
    expect(res.receipt.responseJson["message"]).toBe("wrong flag");
    expect(ctx.srv.submitRequests).toHaveLength(1);
    expect(ctx.db.listSubmissions(CHAL_ID)[0]!.inferred_result).toBe("rejected");

    // Same candidate is permanently deduplicated within the run.
    const again = await gate.submit(CHAL_ID, CODE, { candidate: "flag{wrong-guess}", evidenceIds: ["ev-1"], rationale: "again" }, {});
    expect(again.receipt.inferredResult).toBe("duplicate");
    expect(ctx.srv.submitRequests).toHaveLength(1);

    // A different candidate is still allowed.
    ctx.srv.configure({ submitMode: "explicit-accepted" });
    const next = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "new hypothesis" }, {});
    expect(next.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });

  it("verifies ambiguous submit via list refresh: unchanged counter stays ambiguous", async () => {
    const ctx = await setup({ submitMode: "ambiguous" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("ambiguous");
    expect(res.message).toMatch(/ambiguous/i);
    // One submit POST + one list refresh GET.
    expect(ctx.srv.submitRequests).toHaveLength(1);
    expect(ctx.srv.listRequests).toHaveLength(1);
    expect(res.receipt.responseJson["verification"]).toMatchObject({ found: true, flagsCorrect: 0, isCompleted: false, confirmed: false });
    expect(ctx.db.listSubmissions(CHAL_ID)[0]!.inferred_result).toBe("ambiguous");
  });

  it("verifies ambiguous submit via list refresh: flagsCorrect increment confirms accepted", async () => {
    const ctx = await setup({ submitMode: "accepted-unknown" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const before = ctx.db.getChallenge(RUN_ID, CODE)!;
    expect(before.flags_correct).toBe(0);
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("accepted");
    expect(res.message).toMatch(/confirmed via list/i);
    expect(ctx.srv.listRequests).toHaveLength(1);
    expect(res.receipt.responseJson["verification"]).toMatchObject({ found: true, previousFlagsCorrect: 0, flagsCorrect: 1, confirmed: true });
  });

  it("verifies ambiguous via isCompleted transition even if flagsCorrect did not change", async () => {
    const ctx = await setup({ submitMode: "accepted-unknown", challenges: [{ unique_code: CODE, is_completed: false, flag_count: 1, correct_flag_count: 0 }] });
    addEvidence(ctx, "ev-1", CHAL_ID);
    // Server-side state is initialized from options.challenges; accepted-unknown increments flagsCorrect to 1 == flag_count -> isCompleted true.
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("accepted");
    expect(res.receipt.responseJson["verification"]).toMatchObject({ isCompleted: true, confirmed: true });
  });

  it("treats HTTP 5xx submit as ambiguous, refreshing list and staying ambiguous", async () => {
    const ctx = await setup({ submitMode: "ambiguous-http-500" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("ambiguous");
    expect(ctx.srv.listRequests).toHaveLength(1);
  });

  it("leaves capacity-limited submit pending and allows retrying the same candidate after 429", async () => {
    const ctx = await setup({ submitMode: "rate-limited" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(res.receipt.inferredResult).toBe("pending");
    expect(res.message).toMatch(/capacity|rate/i);
    expect(ctx.db.listSubmissions(CHAL_ID)[0]!.inferred_result).toBe("pending");
    expect(ctx.db.listSubmissions(CHAL_ID)[0]!.response_json).toContain("retryable");
    // A 429 means the server did NOT process the submit, so a retry of the SAME candidate must be
    // allowed to reach the server once capacity recovers (not suppressed as a duplicate).
    ctx.srv.configure({ submitMode: "explicit-accepted" });
    const retry = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "retry" }, {});
    expect(retry.receipt.inferredResult).toBe("accepted");
    expect(ctx.srv.submitRequests).toHaveLength(2);
    // Once accepted, the same candidate is permanently deduplicated.
    const again = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "again" }, {});
    expect(again.receipt.inferredResult).toBe("duplicate");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });

  it("propagates AuthError (401) and leaves the row pending, never rejected", async () => {
    const ctx = await setup({ submitMode: "auth" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    await expect(gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "x" }, {})).rejects.toBeInstanceOf(AuthError);
    const rows = ctx.db.listSubmissions(CHAL_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.inferred_result).toBe("pending");
    expect(rows[0]!.response_json).toContain("auth_failed");
    const logText = JSON.stringify(ctx.logs);
    expect(logText).not.toContain(FIXTURE_TOKEN);
    expect(logText).not.toContain(FAKE_FLAG_ALPHA);
  });
});

// ---------------------------------------------------------------------------- max submissions limit

describe("SubmissionGate max submissions per task", () => {
  it("blocks submissions beyond maxSubmissionsPerTask while not counting gate_rejected attempts", async () => {
    const ctx = await setup({ submitMode: "rejected" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate({ maxSubmissionsPerTask: 2 });

    // Two gate rejections (missing evidence) do not consume the submission budget.
    const g1 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{gate-one}", evidenceIds: [], rationale: "x" }, {});
    const g2 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{gate-two}", evidenceIds: [], rationale: "x" }, {});
    expect(g1.receipt.inferredResult).toBe("gate_rejected");
    expect(g2.receipt.inferredResult).toBe("gate_rejected");

    const r1 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{attempt-1}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    const r2 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{attempt-2}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(r1.receipt.inferredResult).toBe("rejected");
    expect(r2.receipt.inferredResult).toBe("rejected");
    expect(ctx.srv.submitRequests).toHaveLength(2);

    // Third real attempt is blocked with gate_rejected and no POST.
    const r3 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{attempt-3}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(r3.receipt.inferredResult).toBe("gate_rejected");
    expect(r3.message).toMatch(/limit/i);
    expect(r3.receipt.id).toMatch(/^gate_/);
    expect(ctx.srv.submitRequests).toHaveLength(2);
    expect(ctx.db.listSubmissions(CHAL_ID)).toHaveLength(2);
    // A duplicate of an existing candidate is still reported as duplicate (checked before limit).
    const dup = await gate.submit(CHAL_ID, CODE, { candidate: "flag{attempt-1}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(dup.receipt.inferredResult).toBe("duplicate");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });

  it("defaults to 16 submissions per task", async () => {
    const ctx = await setup({ submitModes: ["rejected"] });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    for (let i = 0; i < 16; i++) {
      const r = await gate.submit(CHAL_ID, CODE, { candidate: `flag{attempt-${i}-padding}`, evidenceIds: ["ev-1"], rationale: "x" }, {});
      expect(r.receipt.inferredResult).toBe("rejected");
    }
    const blocked = await gate.submit(CHAL_ID, CODE, { candidate: "flag{attempt-17-padding}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(blocked.receipt.inferredResult).toBe("gate_rejected");
    expect(blocked.message).toMatch(/limit/i);
    expect(ctx.srv.submitRequests).toHaveLength(16);
  }, 20_000);

  it("independent limits per challenge (other challenge unaffected)", async () => {
    const ctx = await setup({ submitMode: "rejected" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    addEvidence(ctx, "ev-2", OTHER_CHAL_ID);
    const gate = ctx.makeGate({ maxSubmissionsPerTask: 1 });
    const a = await gate.submit(CHAL_ID, CODE, { candidate: "flag{a-one}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(a.receipt.inferredResult).toBe("rejected");
    const a2 = await gate.submit(CHAL_ID, CODE, { candidate: "flag{a-two}", evidenceIds: ["ev-1"], rationale: "x" }, {});
    expect(a2.receipt.inferredResult).toBe("gate_rejected");
    const b = await gate.submit(OTHER_CHAL_ID, OTHER_CODE, { candidate: "flag{b-one}", evidenceIds: ["ev-2"], rationale: "x" }, {});
    expect(b.receipt.inferredResult).toBe("rejected");
    expect(ctx.srv.submitRequests).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------- no candidate in DB/logs

describe("SubmissionGate candidate secrecy", () => {
  it("never writes the candidate plaintext to the DB file bytes or logs", async () => {
    const ctx = await setup({ submitModes: ["rejected", "explicit-accepted", "rejected", "explicit-accepted"] });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const secrets = [FAKE_FLAG_ALPHA, FAKE_FLAG_BETA, "flag{rejected-candidate-xyz}", "flag{ambiguous-candidate-xyz}"];

    for (const candidate of secrets) {
      await gate.submit(CHAL_ID, CODE, { candidate, evidenceIds: ["ev-1"], rationale: `rationale mentions ${candidate}` }, {});
    }
    expect(ctx.srv.submitRequests).toHaveLength(4);

    // The server body echoes candidate? Mock server does not; additionally simulate a server echoing it:
    // covered below by configure? For now assert DB + logs + sidecar files.
    // Flush WAL so DB file bytes include everything.
    ctx.db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const stateDir = ctx.stateDir;
    const files: string[] = [];
    const { readdirSync } = await import("node:fs");
    for (const f of readdirSync(stateDir)) files.push(join(stateDir, f));
    const stateBytes = Buffer.concat(files.map((f) => readFileSync(f))).toString("latin1");
    const logText = JSON.stringify(ctx.logs);
    for (const candidate of secrets) {
      expect(stateBytes.includes(candidate), `DB/state must not contain ${candidate}`).toBe(false);
      expect(logText.includes(candidate), `logs must not contain ${candidate}`).toBe(false);
    }
    // Hashes are present instead.
    for (const candidate of secrets) {
      expect(stateBytes.includes(candidateHash(CHAL_ID, candidate))).toBe(true);
    }
    // Token never in DB/logs.
    expect(stateBytes.includes(FIXTURE_TOKEN)).toBe(false);
    expect(logText.includes(FIXTURE_TOKEN)).toBe(false);
  });

  it("scrubs candidate from the stored rationale and receipt for a normal accepted submit", async () => {
    const ctx = await setup({ submitMode: "explicit-accepted" });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    const res = await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: `cand ${FAKE_FLAG_ALPHA}` }, {});
    expect(res.receipt.inferredResult).toBe("accepted");
    expect(JSON.stringify(res.receipt)).not.toContain(FAKE_FLAG_ALPHA);
    const row = ctx.db.listSubmissions(CHAL_ID)[0]!;
    expect(row.rationale).not.toContain(FAKE_FLAG_ALPHA); // rationale also scrubbed on write
    expect(row.rationale).toContain("[REDACTED]");
    expect(row.response_json).not.toContain(FAKE_FLAG_ALPHA);
  });

  it("scrubs candidate echoed back by server in response message", async () => {
    // Simulate a compromised/misbehaving server echoing the flag on a 400 rejection.
    const { createServer } = await import("node:http");
    const seen: string[] = [];
    const echoServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { flag?: string };
        seen.push(body.flag ?? "");
        res.setHeader("content-type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify({ correct: false, message: `wrong flag: ${body.flag}`, echo_flag: body.flag, token_echo: req.headers["benchmark_token"] }));
      });
    });
    await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", () => r()));
    const addr = echoServer.address() as { port: number };
    try {
      const root = mkdtempSync(join(tmpdir(), "arona-subecho-"));
      cleanupDirs.push(root);
      const redactor = new Redactor();
      const config = loadConfig(
        {
          BENCHMARK_BASE_URL: `http://127.0.0.1:${addr.port}`,
          BENCHMARK_TOKEN: FIXTURE_TOKEN,
          LLM_API_BASE: "http://127.0.0.1:9/v1",
          LLM_API_KEY: "fake-llm-key-0123456789abcdef",
          LLM_MODEL: "fake-model",
          ARONA_STATE_DIR: join(root, "state"),
          ARONA_WORKSPACE_DIR: join(root, "work"),
        },
        redactor,
      );
      const logger = new Logger({ level: "debug", redactor, sink: () => {} });
      const db = AronaDb.open(join(root, "state", "state.db"));
      dbs.push(db);
      db.createRun(RUN_ID, {});
      const benchmark = new BenchmarkClient({ baseUrl: config.benchmark.baseUrl, token: config.benchmark.token, apiPrefix: "/openapi/v1", requestTimeoutMs: 5000, maxRetries: 0, sleep: async () => {} });
      const gate = createSubmissionGate({ services: { config, db, logger, redactor, benchmark, runId: RUN_ID } });
      db.insertToolCall({ id: "tc-echo", challenge_id: CHAL_ID, session_id: null, tool_name: "arona_bash", args_summary: "", result_summary: "", artifact_path: null, sha256: null, created_at: new Date().toISOString() });
      db.insertEvidence({ id: "ev-echo", challenge_id: CHAL_ID, kind: "command_output", source: "arona_bash", source_tool_call_id: "tc-echo", path: null, sha256: null, snippet: "s", confidence: "observed", created_at: new Date().toISOString() });

      const secretCandidate = "flag{echoed-by-server-9876}";
      const res = await gate.submit(CHAL_ID, CODE, { candidate: secretCandidate, evidenceIds: ["ev-echo"], rationale: "x" }, {});
      expect(res.receipt.inferredResult).toBe("rejected");
      expect(JSON.stringify(res.receipt)).not.toContain(secretCandidate);
      expect(JSON.stringify(res.receipt)).not.toContain(FIXTURE_TOKEN);
      expect(res.receipt.responseJson["response"]).toMatchObject({ echo_flag: "[REDACTED]", correct: false });
      const row = db.listSubmissions(CHAL_ID)[0]!;
      expect(row.response_json).not.toContain(secretCandidate);
      expect(row.response_json).not.toContain(FIXTURE_TOKEN);
    } finally {
      await new Promise<void>((r) => echoServer.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------- report

describe("Run report", () => {
  it("builds a secret-free aggregate report and writes it 0600", async () => {
    // Two flags on the challenge so the first accept does not flip isCompleted (keeps the third submit ambiguous).
    const ctx = await setup({
      submitModes: ["explicit-accepted", "rejected", "ambiguous"],
      challenges: [
        { unique_code: CODE, name: "Mock lab", is_completed: false, flag_count: 2, correct_flag_count: 0, container_status: "running" },
        { unique_code: OTHER_CODE, is_completed: false, flag_count: 1, correct_flag_count: 0, container_status: "running" },
      ],
    });
    addEvidence(ctx, "ev-1", CHAL_ID);
    const gate = ctx.makeGate();
    await gate.submit(CHAL_ID, CODE, { candidate: FAKE_FLAG_ALPHA, evidenceIds: ["ev-1"], rationale: "ok" }, {});
    await gate.submit(CHAL_ID, CODE, { candidate: "flag{wrong-report-1}", evidenceIds: ["ev-1"], rationale: "bad" }, {});
    await gate.submit(CHAL_ID, CODE, { candidate: "flag{ambig-report-1}", evidenceIds: ["ev-1"], rationale: "maybe" }, {});
    ctx.db.updateChallengeStatus(RUN_ID, CODE, "CLOSED");

    const report = buildRunReport(ctx.db, RUN_ID, { scheduler: { status: "completed", capacityBackoffCount: 0 } });
    expect(report["run"]).toMatchObject({ id: RUN_ID, status: "running" });
    expect(report["scheduler"]).toEqual({ status: "completed", capacityBackoffCount: 0 });
    const counts = report["counts"] as Record<string, unknown>;
    expect(counts["challenges"]).toBe(2);
    expect(counts["submissions"]).toBe(3);
    expect(counts["evidence"]).toBe(1);
    expect(counts["submissionsByResult"]).toEqual({ accepted: 1, rejected: 1, ambiguous: 1 });
    const challenges = report["challenges"] as Array<Record<string, unknown>>;
    expect(challenges.some((c) => c["uniqueCode"] === CODE && c["status"] === "CLOSED")).toBe(true);
    const text = JSON.stringify(report);
    expect(text).not.toContain(FAKE_FLAG_ALPHA);
    expect(text).not.toContain("flag{wrong-report-1}");
    expect(text).not.toContain("flag{ambig-report-1}");
    expect(text).not.toContain(FIXTURE_TOKEN);

    const outPath = join(ctx.stateDir, "runs", RUN_ID, "report.json");
    expect(existsSync(outPath)).toBe(false);
    writeRunReport(report, outPath);
    expect(existsSync(outPath)).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    const disk = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(disk["run"]).toEqual(report["run"]);
    expect(readFileSync(outPath, "utf8")).not.toContain(FIXTURE_TOKEN);
  });
});
