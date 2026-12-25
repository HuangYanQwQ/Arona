import { describe, it, expect } from "vitest";
import { createMockBenchmarkServer } from "../mock/benchmark-server.js";
import { makeTestContext } from "../mock/helpers.js";
import { Scheduler } from "../../src/controller/scheduler.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import type { CommanderRunner } from "../../src/contracts.js";

describe("scheduler prestarted (SDK driver owns lifecycle)", () => {
  it("skips start and never closes when prestartedAddresses is set", async () => {
    const ctx = makeTestContext();
    const srv = await createMockBenchmarkServer({
      token: ctx.config.benchmark.token.revealForTrustedUse(),
      challenges: [{ unique_code: "CHAL-SDK", is_completed: false, flag_count: 1, correct_flag_count: 0 }],
      startAddress: "127.0.0.1:4600",
    });
    let seenAddr: string[] = [];
    const commander: CommanderRunner = {
      async runChallenge(c) {
        seenAddr = c.challenge.addresses;
        return { status: "completed", flagsAccepted: 1, flagsSubmitted: 1, summary: "ok", evidenceIds: [] };
      },
      async cleanup() {},
    };
    const client = new BenchmarkClient({
      baseUrl: srv.url, token: ctx.config.benchmark.token, apiPrefix: "/openapi/v1", requestTimeoutMs: 3000, retryBaseMs: 1, maxRetries: 1, random: () => 0, sleep: async () => {},
    });
    const sched = new Scheduler(
      { config: ctx.config, db: ctx.db, logger: ctx.logger, benchmark: client, commander, runId: "run-sdk" },
      { onlyUniqueCode: "CHAL-SDK", prestartedAddresses: ["10.0.0.5:8080"] },
    );
    const res = await sched.run(new AbortController().signal);
    expect(res.status).toBe("completed");
    expect(seenAddr).toEqual(["10.0.0.5:8080"]);
    expect(srv.startRequests).toHaveLength(0);
    expect(srv.closeRequests).toHaveLength(0);
    await srv.stop();
    ctx.cleanup();
  });
});
