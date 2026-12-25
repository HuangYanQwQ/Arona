/**
 * CLI `solve` mode + scheduler solve options: single-challenge filter, retry rounds,
 * task budget cap, no touching other challenges.
 */
import { describe, it, expect } from "vitest";
import { createMockBenchmarkServer } from "../mock/benchmark-server.js";
import { FAKE_FLAG_ALPHA } from "../mock/benchmark-fixture.js";
import { makeTestContext } from "../mock/helpers.js";
import { Scheduler } from "../../src/controller/scheduler.js";
import type { CommanderRunner } from "../../src/contracts.js";

describe("scheduler solve options", () => {
  it("restricts to single unique_code and leaves other challenges untouched", async () => {
    const ctx = makeTestContext();
    const srv = await createMockBenchmarkServer({
      token: ctx.config.benchmark.token.revealForTrustedUse(),
      challenges: [
        { unique_code: "CHAL-A", is_completed: false, flag_count: 1, correct_flag_count: 0 },
        { unique_code: "CHAL-B", is_completed: false, flag_count: 1, correct_flag_count: 0 },
      ],
      startAddress: "127.0.0.1:4500",
      submitMode: "explicit-accepted",
    });
    const calls: string[] = [];
    const commander: CommanderRunner = {
      async runChallenge(c) {
        calls.push(c.challenge.uniqueCode);
        return { status: "completed", flagsAccepted: 1, flagsSubmitted: 1, summary: "ok", evidenceIds: [] };
      },
      async cleanup() {},
    };
    const client = new (await import("../../src/benchmark/client.js")).BenchmarkClient({
      baseUrl: srv.url, token: ctx.config.benchmark.token, apiPrefix: "/openapi/v1", requestTimeoutMs: 3000, retryBaseMs: 1, maxRetries: 1, random: () => 0, sleep: async () => {},
    });
    const sched = new Scheduler(
      { config: ctx.config, db: ctx.db, logger: ctx.logger, benchmark: client, commander, runId: "run-solve" },
      { onlyUniqueCode: "CHAL-B", taskMaxSeconds: 300 },
    );
    const res = await sched.run(new AbortController().signal);
    expect(res.status).toBe("completed");
    expect(calls).toEqual(["CHAL-B"]);
    expect(res.tasks.map((t) => t.uniqueCode)).toEqual(["CHAL-B"]);
    // CHAL-A remains DISCOVERED in DB, never started.
    expect(ctx.db.getChallenge("run-solve", "CHAL-A")?.status).toBe("DISCOVERED");
    expect(ctx.db.getChallenge("run-solve", "CHAL-B")?.status).toBe("CLOSED");
    await srv.stop();
    ctx.cleanup();
  });

  it("returns task budget capped by taskMaxSeconds", async () => {
    const ctx = makeTestContext();
    const srv = await createMockBenchmarkServer({
      token: ctx.config.benchmark.token.revealForTrustedUse(),
      challenges: [{ unique_code: "CHAL-T", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startAddress: "127.0.0.1:4501",
      submitMode: "explicit-accepted",
    });
    let deadline: number | undefined;
    const commander: CommanderRunner = {
      async runChallenge(c) {
        deadline = c.deadlineMs;
        return { status: "completed", flagsAccepted: 1, flagsSubmitted: 1, summary: "ok", evidenceIds: [] };
      },
      async cleanup() {},
    };
    const client = new (await import("../../src/benchmark/client.js")).BenchmarkClient({
      baseUrl: srv.url, token: ctx.config.benchmark.token, apiPrefix: "/openapi/v1", requestTimeoutMs: 3000, retryBaseMs: 1, maxRetries: 1, random: () => 0, sleep: async () => {},
    });
    const start = Date.now();
    const sched = new Scheduler(
      { config: ctx.config, db: ctx.db, logger: ctx.logger, benchmark: client, commander, runId: "run-solve2" },
      { onlyUniqueCode: "CHAL-T", taskMaxSeconds: 300 },
    );
    await sched.run(new AbortController().signal);
    expect(deadline).toBeDefined();
    expect(deadline! - start).toBeLessThanOrEqual(300_000 + 5000);
    await srv.stop();
    ctx.cleanup();
  });

  it("returns challenge_not_found_in_list error when code missing", async () => {
    const ctx = makeTestContext();
    const srv = await createMockBenchmarkServer({
      token: ctx.config.benchmark.token.revealForTrustedUse(),
      challenges: [{ unique_code: "CHAL-ONLY", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startAddress: "127.0.0.1:4502",
    });
    const commander: CommanderRunner = {
      async runChallenge() { throw new Error("must not be called"); },
      async cleanup() {},
    };
    const client = new (await import("../../src/benchmark/client.js")).BenchmarkClient({
      baseUrl: srv.url, token: ctx.config.benchmark.token, apiPrefix: "/openapi/v1", requestTimeoutMs: 3000, retryBaseMs: 1, maxRetries: 1, random: () => 0, sleep: async () => {},
    });
    const sched = new Scheduler(
      { config: ctx.config, db: ctx.db, logger: ctx.logger, benchmark: client, commander, runId: "run-solve3" },
      { onlyUniqueCode: "NOPE" },
    );
    const res = await sched.run(new AbortController().signal);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("challenge_not_found_in_list");
    await srv.stop();
    ctx.cleanup();
  });
});
