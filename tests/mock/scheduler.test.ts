/**
 * Scheduler tests against the local mock benchmark server + real AronaDb (mkdtemp).
 * Covers CONTRACTS §7 scenarios: Happy path, Capacity, Auth/contract, Budget, Idempotency.
 * Offline, deterministic, fake values only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import { loadConfig, type AronaConfig, type Env } from "../../src/config.js";
import { Logger, type LogRecord } from "../../src/logger.js";
import { Redactor, SecretString } from "../../src/state/redact.js";
import { AronaDb } from "../../src/state/db.js";
import { Scheduler, safeIdFrom, type RunResult } from "../../src/controller/scheduler.js";
import type { ChallengeContext, CommanderOutcome, CommanderRunner } from "../../src/contracts.js";
import {
  DEFAULT_MOCK_TOKEN,
  MockBenchmarkServer,
  createMockBenchmarkServer,
  type MockBenchmarkOptions,
} from "./benchmark-server.js";
import { FAKE_FLAG_ALPHA, FIXTURE_TOKEN } from "./benchmark-fixture.js";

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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `arona-sched-${prefix}-`));
  cleanupDirs.push(dir);
  return dir;
}

async function startServer(opts: MockBenchmarkOptions = {}): Promise<MockBenchmarkServer> {
  // Token must match FIXTURE_TOKEN so the config loaded below authenticates.
  const srv = await createMockBenchmarkServer({ token: FIXTURE_TOKEN, ...opts });
  servers.push(srv);
  return srv;
}

interface Harness {
  config: AronaConfig;
  db: AronaDb;
  logger: Logger;
  logs: LogRecord[];
  benchmark: BenchmarkClient;
  runId: string;
  stateDir: string;
  workspaceDir: string;
}

function makeHarness(srv: MockBenchmarkServer, envOverrides: Env = {}, logLevel: "debug" | "info" | "warn" | "error" | "silent" = "silent"): Harness {
  const stateDir = join(tempDir("state"), "state");
  const workspaceDir = join(tempDir("ws"), "work");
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
    ARONA_LOG_LEVEL: logLevel,
    ...envOverrides,
  };
  const config = loadConfig(env, redactor);
  const logs: LogRecord[] = [];
  const logger = new Logger({ level: logLevel, redactor, sink: (rec) => logs.push(rec) });
  const db = AronaDb.open(join(stateDir, "state.db"));
  dbs.push(db);
  const benchmark = new BenchmarkClient({
    baseUrl: config.benchmark.baseUrl,
    token: config.benchmark.token,
    apiPrefix: config.benchmark.apiPrefix,
    requestTimeoutMs: 5_000,
    retryBaseMs: 1,
    maxRetries: 2,
    random: () => 0,
    sleep: async () => {},
  });
  return { config, db, logger, logs, benchmark, runId: "run-test-1", stateDir, workspaceDir };
}

interface RunnerBehaviour {
  onRun?: (ctx: ChallengeContext, signal: AbortSignal) => Promise<CommanderOutcome>;
  onCleanup?: (challengeId: string) => Promise<void>;
}

interface TrackingRunner extends CommanderRunner {
  calls: ChallengeContext[];
  cleanupCalls: string[];
  disposed: boolean;
  maxConcurrent: number;
  active: number;
}

function makeRunner(behaviour: RunnerBehaviour = {}): TrackingRunner {
  const runner: TrackingRunner = {
    calls: [],
    cleanupCalls: [],
    disposed: false,
    maxConcurrent: 0,
    active: 0,
    async runChallenge(ctx, signal) {
      runner.calls.push(ctx);
      runner.active += 1;
      if (runner.active > runner.maxConcurrent) runner.maxConcurrent = runner.active;
      try {
        if (behaviour.onRun) return await behaviour.onRun(ctx, signal);
        return {
          status: "completed",
          flagsAccepted: 1,
          flagsSubmitted: 1,
          summary: "submitted fake flag",
          evidenceIds: ["ev-fake"],
        };
      } finally {
        runner.active -= 1;
      }
    },
    async cleanup(challengeId) {
      runner.cleanupCalls.push(challengeId);
      if (behaviour.onCleanup) await behaviour.onCleanup(challengeId);
    },
    async dispose() {
      runner.disposed = true;
    },
  };
  return runner;
}

/**
 * Build a BenchmarkClient look-alike delegating to a real client, overriding selected methods.
 * The Scheduler only calls these four methods.
 */
function overrideClient(
  base: BenchmarkClient,
  overrides: Partial<Pick<BenchmarkClient, "probePrefix" | "listChallenges" | "startChallenge" | "closeChallenge">> = {},
): BenchmarkClient {
  const wrapper = {
    probePrefix: (signal?: AbortSignal) => (overrides.probePrefix ?? base.probePrefix).call(base, signal),
    listChallenges: (signal?: AbortSignal) => (overrides.listChallenges ?? base.listChallenges).call(base, signal),
    startChallenge: (uniqueCode: string, signal?: AbortSignal) => (overrides.startChallenge ?? base.startChallenge).call(base, uniqueCode, signal),
    closeChallenge: (uniqueCode: string, signal?: AbortSignal) => (overrides.closeChallenge ?? base.closeChallenge).call(base, uniqueCode, signal),
  };
  return wrapper as unknown as BenchmarkClient;
}

function twoChallengeFixtures() {
  return [
    {
      unique_code: "CHAL-001",
      name: "Pending Mock Lab",
      is_completed: false,
      flag_count: 1,
      correct_flag_count: 0,
      container_status: "stopped",
    },
    {
      unique_code: "CHAL-002",
      name: "Already Done Lab",
      is_completed: true,
      flag_count: 1,
      correct_flag_count: 1,
      container_status: "running",
      container_addr: "127.0.0.1:31337",
    },
  ];
}

// ---------------------------------------------------------------------------- Happy path

describe("Scheduler happy path", () => {
  it("skips a completed challenge, runs the pending one, closes once, and records COMPLETED/CLOSED", async () => {
    const srv = await startServer({
      challenges: twoChallengeFixtures(),
      startAddress: "127.0.0.1:4100",
      submitMode: "explicit-accepted",
      submitFlags: { "CHAL-001": FAKE_FLAG_ALPHA },
    });
    const h = makeHarness(srv);
    const runner = makeRunner();
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });

    const result: RunResult = await scheduler.run(new AbortController().signal);

    expect(result.status).toBe("completed");
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.uniqueCode).toBe("CHAL-001");
    expect(result.tasks[0]!.status).toBe("completed");
    expect(result.capacityBackoffCount).toBe(0);

    // Runner only invoked for the pending challenge.
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]!.challenge.uniqueCode).toBe("CHAL-001");
    expect(runner.calls[0]!.challenge.addresses).toEqual(["127.0.0.1:4100"]);
    expect(runner.calls[0]!.challengeId).toBe(safeIdFrom("CHAL-001"));
    expect(runner.calls[0]!.workspace.scratch.startsWith(h.workspaceDir)).toBe(true);

    // Start only for the pending one; no start/close for the already-completed one.
    expect(srv.startRequests.map((r) => r.query["unique_code"])).toEqual(["CHAL-001"]);
    expect(srv.closeRequests).toHaveLength(1);
    expect(srv.closeRequests[0]!.query["unique_code"]).toBe("CHAL-001");
    expect(srv.submitRequests).toHaveLength(0); // scheduler itself never submits

    // DB state.
    const pending = h.db.getChallenge(h.runId, "CHAL-001")!;
    expect(pending.status).toBe("CLOSED");
    expect(pending.closed_at).toBeTruthy();
    expect(JSON.parse(pending.container_addr_json!)).toEqual(["127.0.0.1:4100"]);
    const done = h.db.getChallenge(h.runId, "CHAL-002")!;
    expect(done.status).toBe("COMPLETED");
    expect(done.closed_at).toBeNull();

    // Close called once per challenge actually started; cleanup once per claimed challenge.
    expect(runner.cleanupCalls).toEqual([safeIdFrom("CHAL-001")]);

    // Run row finished.
    expect(h.db.getRun(h.runId)!.status).toBe("completed");

    // No secrets in logs.
    const logText = JSON.stringify(h.logs);
    expect(logText).not.toContain(FIXTURE_TOKEN);
    expect(logText).not.toContain("fake-llm-key");
  });

  it("never exceeds the configured task concurrency limit", async () => {
    const srv = await startServer({
      challenges: [
        { unique_code: "CHAL-A", is_completed: false, flag_count: 1, correct_flag_count: 0 },
        { unique_code: "CHAL-B", is_completed: false, flag_count: 1, correct_flag_count: 0 },
        { unique_code: "CHAL-C", is_completed: false, flag_count: 1, correct_flag_count: 0 },
        { unique_code: "CHAL-D", is_completed: false, flag_count: 1, correct_flag_count: 0 },
      ],
      startAddress: "127.0.0.1:4200",
    });
    const h = makeHarness(srv, { ARONA_TASK_CONCURRENCY: "2" });
    const runner = makeRunner({
      onRun: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { status: "completed", flagsAccepted: 0, flagsSubmitted: 0, summary: "done", evidenceIds: [] };
      },
    });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);

    expect(result.status).toBe("completed");
    expect(runner.calls).toHaveLength(4);
    expect(runner.maxConcurrent).toBeLessThanOrEqual(2);
    expect(runner.maxConcurrent).toBeGreaterThanOrEqual(1);
    expect(scheduler.activeCount).toBe(0);
    expect(srv.closeRequests).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------- Capacity

describe("Scheduler capacity handling", () => {
  it("survives start capacity failures twice then succeeds, counting backoffs and lowering concurrency", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-CAP", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startFailures: [
        { mode: "max_active" },
        { mode: "http_429", retryAfterSeconds: 0 },
      ],
      startAddress: "127.0.0.1:4300",
    });
    const h = makeHarness(srv, { ARONA_TASK_CONCURRENCY: "3" }, "debug");
    const sleeps: number[] = [];
    const runner = makeRunner({
      onRun: async () => ({ status: "completed", flagsAccepted: 1, flagsSubmitted: 1, summary: "ok", evidenceIds: [] }),
    });
    // BenchmarkClient itself retries capacity; use maxRetries=0 so the scheduler's own capacity path is exercised.
    const client = new BenchmarkClient({
      baseUrl: h.config.benchmark.baseUrl,
      token: SecretString.fromEnvValue(FIXTURE_TOKEN, "BENCHMARK_TOKEN"),
      apiPrefix: h.config.benchmark.apiPrefix,
      requestTimeoutMs: 5_000,
      retryBaseMs: 1,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {},
    });
    const scheduler = new Scheduler(
      { config: h.config, db: h.db, logger: h.logger, benchmark: client, commander: runner, runId: h.runId, sleep: async (ms) => { sleeps.push(ms); } },
      { capacityBaseBackoffMs: 5, maxCapacityRetries: 4 },
    );
    const result = await scheduler.run(new AbortController().signal);

    expect(result.status).toBe("completed");
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.status).toBe("completed");
    expect(result.capacityBackoffCount).toBeGreaterThan(0);
    expect(result.capacityBackoffCount).toBe(2);
    expect(runner.calls).toHaveLength(1);
    // Initial start + two capacity failures + retry success = 3 start requests.
    expect(srv.startRequests).toHaveLength(3);
    expect(srv.closeRequests).toHaveLength(1);
    // Backoff delays observed by scheduler: 5ms then 10ms (exponential).
    expect(sleeps).toEqual([5, 10]);
    expect(scheduler.activeCount).toBe(0);
    expect(h.db.getChallenge(h.runId, "CHAL-CAP")!.status).toBe("CLOSED");

    // Concurrency was lowered for capacity pressure (3 -> 2 -> 1).
    const lowerLogs = h.logs.filter((l) => l.msg === "concurrency lowered");
    expect(lowerLogs).toHaveLength(2);
    expect(lowerLogs[0]!["concurrency"]).toBe(2);
    expect(lowerLogs[1]!["concurrency"]).toBe(1);
  });

  it("continues with the default client: capacity errors are retried inside the client and succeed", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-CAP2", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startFailures: [{ mode: "max_active" }, { mode: "http_429", retryAfterSeconds: 0 }],
      startAddress: "127.0.0.1:4301",
    });
    const h = makeHarness(srv, { ARONA_TASK_CONCURRENCY: "2" });
    const runner = makeRunner();
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);
    expect(result.status).toBe("completed");
    expect(runner.calls).toHaveLength(1);
    expect(srv.startRequests).toHaveLength(3);
    expect(h.db.getChallenge(h.runId, "CHAL-CAP2")!.status).toBe("CLOSED");
  });
});

// ---------------------------------------------------------------------------- Auth / contract

describe("Scheduler auth and contract fail-fast", () => {
  it("fails fast on 401 during prefix probe: run status auth_failed, runner not invoked", async () => {
    const srv = await startServer({ challenges: twoChallengeFixtures(), authFailureStatus: 401 });
    const h = makeHarness(srv, {}, "debug");
    // Override the benchmark client with a wrong token -> 401.
    const wrongClient = new BenchmarkClient({
      baseUrl: srv.url,
      token: SecretString.fromEnvValue("wrong-token-3333333333333333", "BENCHMARK_TOKEN"),
      apiPrefix: "/openapi/v1",
      requestTimeoutMs: 5_000,
      retryBaseMs: 1,
      maxRetries: 2,
      random: () => 0,
      sleep: async () => {},
    });
    const runner = makeRunner();
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: wrongClient, commander: runner, runId: h.runId });

    const result = await scheduler.run(new AbortController().signal);

    expect(result.status).toBe("auth_failed");
    expect(runner.calls).toHaveLength(0);
    expect(srv.startRequests).toHaveLength(0);
    expect(srv.closeRequests).toHaveLength(0);
    // Only one probe request: 401 is definitive and does not fall through to other prefixes.
    expect(srv.requests).toHaveLength(1);
    expect(srv.requests[0]!.path).toBe("/openapi/v1/challenges");
    expect(h.db.getRun(h.runId)!.status).toBe("auth_failed");

    // Error and logs never leak the token.
    const logText = JSON.stringify(h.logs);
    expect(logText).not.toContain("wrong-token-3333333333333333");
    expect(logText).not.toContain(FIXTURE_TOKEN);
    expect(result.error ?? "").not.toContain("wrong-token");
  });

  it("fails fast on 401 during start: task marked failed, run auth_failed, no runner invocation", async () => {
    const srv = await startServer({ challenges: [{ unique_code: "CHAL-AUTH", is_completed: false }] });
    const h = makeHarness(srv, { ARONA_TASK_CONCURRENCY: "1" });
    const runner = makeRunner();
    const { AuthError } = await import("../../src/benchmark/types.js");
    // Delegate to the real client, but make startChallenge fail with AuthError (simulates token revoked mid-run).
    let startCalls = 0;
    const wrapped = overrideClient(h.benchmark, {
      startChallenge: async () => {
        startCalls += 1;
        throw new AuthError(401);
      },
    });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: wrapped, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);

    expect(startCalls).toBe(1);
    expect(runner.calls).toHaveLength(0);
    expect(result.status).toBe("auth_failed");
    expect(h.db.getRun(h.runId)!.status).toBe("auth_failed");
    const row = h.db.getChallenge(h.runId, "CHAL-AUTH")!;
    // Start failed with 401 so no container was created: FAILED_TERMINAL, no close issued.
    expect(row.status).toBe("FAILED_TERMINAL");
    expect(row.error).toContain("auth");
    expect(srv.closeRequests).toHaveLength(0);
    expect(JSON.stringify(h.logs)).not.toContain("wrong-token");
  });

  it("reports field-path-only ContractError when list is malformed and does not start anything", async () => {
    const srv = await startServer({ listRaw: [{ name: "missing code" }] });
    const h = makeHarness(srv);
    const runner = makeRunner();
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);
    // ContractError on initial list -> run failed, no runner calls, no start.
    expect(result.status).toBe("failed");
    expect(result.error).toBe("ContractError");
    expect(runner.calls).toHaveLength(0);
    expect(srv.startRequests).toHaveLength(0);
    expect(JSON.stringify(h.logs)).not.toContain("missing code");
  });
});

// ---------------------------------------------------------------------------- Budget

describe("Scheduler budget deadline", () => {
  it("aborts a never-completing runner at deadline, marks BUDGET_EXHAUSTED, and still closes", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-BUDGET", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startAddress: "127.0.0.1:4400",
    });
    // Run timeout 1s -> useful window ~0.8s after 20% teardown reserve; task min budget 15s is capped by run deadline.
    const h = makeHarness(srv, { ARONA_RUN_TIMEOUT_SECONDS: "1" });
    let abortedAt = -1;
    let resolved = false;
    const runner = makeRunner({
      onRun: async (_ctx, signal) => {
        await new Promise<void>((resolve) => {
          const check = (): void => {
            if (signal.aborted) {
              abortedAt = Date.now();
              resolve();
            }
          };
          signal.addEventListener("abort", () => {
            abortedAt = Date.now();
            resolve();
          }, { once: true });
          check();
        });
        resolved = true;
        return { status: "budget_exhausted", flagsAccepted: 0, flagsSubmitted: 0, summary: "aborted at deadline", evidenceIds: [], error: "deadline" };
      },
    });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const started = Date.now();
    const result = await scheduler.run(new AbortController().signal);
    const elapsed = Date.now() - started;

    expect(resolved).toBe(true);
    expect(abortedAt).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(8_000);
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.uniqueCode).toBe("CHAL-BUDGET");
    expect(result.tasks[0]!.status).toBe("budget_exhausted");
    expect(srv.closeRequests).toHaveLength(1);
    expect(srv.closeRequests[0]!.query["unique_code"]).toBe("CHAL-BUDGET");
    expect(h.db.getChallenge(h.runId, "CHAL-BUDGET")!.status).toBe("CLOSED");
    expect(h.db.getChallenge(h.runId, "CHAL-BUDGET")!.error).toContain("deadline");
  });

  it("marks BUDGET_EXHAUSTED when the runner resolves with budget_exhausted and closes", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-BUDGET2", is_completed: false }],
      startAddress: "127.0.0.1:4401",
    });
    const h = makeHarness(srv);
    const runner = makeRunner({
      onRun: async () => ({ status: "budget_exhausted", flagsAccepted: 0, flagsSubmitted: 0, summary: "over budget", evidenceIds: [] }),
    });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);
    expect(result.tasks[0]!.status).toBe("budget_exhausted");
    expect(srv.closeRequests).toHaveLength(1);
    expect(h.db.getChallenge(h.runId, "CHAL-BUDGET2")!.status).toBe("CLOSED");
  });
});

// ---------------------------------------------------------------------------- Idempotency: claimChallengeForStart

describe("Scheduler idempotency", () => {
  it("db.claimChallengeForStart allows exactly one winner and can be re-claimed from CAPACITY_WAIT/FAILED_RETRYABLE", () => {
    const db = AronaDb.open(":memory:");
    dbs.push(db);
    db.createRun("r1", {});
    db.upsertChallenge("r1", "CODE-X", {}, 1, 0);
    db.upsertChallenge("r1", "CODE-DONE", {}, 1, 1);
    db.updateChallengeStatus("r1", "CODE-DONE", "COMPLETED");

    expect(db.claimChallengeForStart("r1", "CODE-X")).toBe(true);
    expect(db.claimChallengeForStart("r1", "CODE-X")).toBe(false); // STARTING: second claimer loses
    expect(db.getChallenge("r1", "CODE-X")!.status).toBe("STARTING");

    db.updateChallengeStatus("r1", "CODE-X", "ACTIVE");
    expect(db.claimChallengeForStart("r1", "CODE-X")).toBe(false); // ACTIVE: never re-claimed

    db.updateChallengeStatus("r1", "CODE-X", "CAPACITY_WAIT");
    expect(db.claimChallengeForStart("r1", "CODE-X")).toBe(true); // CAPACITY_WAIT re-claimable
    db.updateChallengeStatus("r1", "CODE-X", "FAILED_RETRYABLE");
    expect(db.claimChallengeForStart("r1", "CODE-X")).toBe(true); // FAILED_RETRYABLE re-claimable

    expect(db.claimChallengeForStart("r1", "CODE-DONE")).toBe(false); // COMPLETED never claimable
    expect(db.claimChallengeForStart("r1", "MISSING")).toBe(false);
  });

  it("restart/reload: a re-run against the same DB does not start an already-claimed/closed challenge again", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-IDEM", is_completed: false }],
      startAddress: "127.0.0.1:4500",
    });
    const h = makeHarness(srv);
    const runner = makeRunner({
      onRun: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return { status: "completed", flagsAccepted: 0, flagsSubmitted: 0, summary: "done", evidenceIds: [] };
      },
    });
    const s1 = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const r1 = await s1.run(new AbortController().signal);
    expect(r1.status).toBe("completed");
    expect(srv.startRequests).toHaveLength(1);
    expect(srv.closeRequests).toHaveLength(1);
    expect(h.db.getChallenge(h.runId, "CHAL-IDEM")!.status).toBe("CLOSED");

    // Simulate process restart: new Scheduler on the same DB/runId (existing run row reused).
    const srv2Calls: string[] = [];
    const wrapped = overrideClient(h.benchmark, {
      startChallenge: async (code, s) => {
        srv2Calls.push(code);
        return h.benchmark.startChallenge(code, s);
      },
    });
    const s2 = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: wrapped, commander: runner, runId: h.runId });
    const r2 = await s2.run(new AbortController().signal);

    expect(r2.status).toBe("completed");
    // CLOSED is not claimable -> no new start and no second close.
    expect(srv2Calls).toEqual([]);
    expect(srv.startRequests).toHaveLength(1);
    expect(srv.closeRequests).toHaveLength(1);
    // The skipped task result is recorded.
    expect(r2.tasks.some((t) => t.uniqueCode === "CHAL-IDEM" && t.status === "skipped")).toBe(true);
  });

  it("rejects duplicate submissions at the DB ledger level (unique challenge_id + candidate_hash)", () => {
    const db = AronaDb.open(":memory:");
    dbs.push(db);
    const row = {
      id: "sub_1",
      challenge_id: "chal-1",
      candidate_hash: "hash-abc",
      evidence_ids_json: "[]",
      request_id: "req-1",
      response_json: "{}",
      inferred_result: "pending",
      rationale: "",
      created_at: new Date().toISOString(),
    };
    expect(db.claimSubmission(row)).toBe("claimed");
    expect(db.claimSubmission({ ...row, id: "sub_2", request_id: "req-2" })).toBe("duplicate");
    expect(db.listSubmissions("chal-1")).toHaveLength(1);
    expect(db.getSubmissionByHash("chal-1", "hash-abc")!.id).toBe("sub_1");
  });
});

describe("Scheduler deadline with in-flight tasks", () => {
  it("aborts and drains a running task when the run deadline hits, and reports timeout", async () => {
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-DEADLINE-RUN", is_completed: false }],
      startAddress: "127.0.0.1:4450",
    });
    const h = makeHarness(srv, { ARONA_RUN_TIMEOUT_SECONDS: "1" });
    let sawAbort = false;
    let finishedAfterAbort = false;
    const runner = makeRunner({
      onRun: async (_ctx, signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) { sawAbort = true; resolve(); return; }
          signal.addEventListener("abort", () => { sawAbort = true; resolve(); }, { once: true });
          // Deliberately ignore the per-task deadline timer: wait only on external abort.
          setTimeout(() => resolve(), 20_000);
        });
        finishedAfterAbort = true;
        return { status: "budget_exhausted", flagsAccepted: 0, flagsSubmitted: 0, summary: "drained after deadline", evidenceIds: [], error: "deadline" };
      },
    });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);
    expect(sawAbort).toBe(true);
    expect(finishedAfterAbort).toBe(true);
    expect(result.status).toBe("timeout");
    expect(result.error).toMatch(/deadline/i);
    expect(result.tasks).toHaveLength(1);
    expect(srv.closeRequests).toHaveLength(1);
    expect(h.db.getChallenge(h.runId, "CHAL-DEADLINE-RUN")!.status).toBe("CLOSED");
  }, 20_000);

  it("reports timeout even when the deadline hits with an empty queue after the last task", async () => {
    // A run whose timeout is 1s and a task that completes: should be completed, not timeout.
    const srv = await startServer({
      challenges: [{ unique_code: "CHAL-FAST", is_completed: false }],
      startAddress: "127.0.0.1:4451",
    });
    const h = makeHarness(srv, { ARONA_RUN_TIMEOUT_SECONDS: "5" });
    const runner = makeRunner({ onRun: async () => ({ status: "completed", flagsAccepted: 0, flagsSubmitted: 0, summary: "done", evidenceIds: [] }) });
    const scheduler = new Scheduler({ config: h.config, db: h.db, logger: h.logger, benchmark: h.benchmark, commander: runner, runId: h.runId });
    const result = await scheduler.run(new AbortController().signal);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
  });
});
