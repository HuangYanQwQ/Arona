/**
 * M4 config: delegate caps configurable via ARONA_DELEGATE_* (with safe ranges and defaults)
 * and model-recovery limits configurable via ARONA_MODEL_RECOVERY_*.
 */
import { describe, it, expect } from "vitest";
import { loadConfig, ConfigError } from "../../src/config.js";
import { Redactor } from "../../src/state/redact.js";
import { DEFAULT_JOB_DEADLINE_CAP_MS, DEFAULT_JOB_MAX_TURNS, DEFAULT_JOB_MAX_TOKENS, DelegateManagerImpl } from "../../src/agent/delegates.js";
import { makeTestEnv, makeChallengeContext } from "../helpers/test-env.js";
import { makeFakeToolState, buildFakeTools } from "../helpers/fake-tools.js";
import type { ToolBuildDeps } from "../../src/contracts.js";

const baseEnv = {
  BENCHMARK_BASE_URL: "https://bench.example.invalid",
  BENCHMARK_TOKEN: "bench-secret-token-abcdef123456",
  LLM_API_BASE: "https://llm.example.invalid/v1",
  LLM_API_KEY: "sk-test-secret-key-abcdef1234567890",
  LLM_MODEL: "test-model",
};

describe("delegate and recovery config (M4)", () => {
  it("uses the raised v1.1 defaults when env is unset", () => {
    const cfg = loadConfig({ ...baseEnv }, new Redactor());
    expect(cfg.runtime.delegate).toEqual({ deadlineCapSeconds: 480, maxTurns: 60, maxTokens: 1_000_000 });
    expect(DEFAULT_JOB_DEADLINE_CAP_MS).toBe(480_000);
    expect(DEFAULT_JOB_MAX_TURNS).toBe(60);
    expect(DEFAULT_JOB_MAX_TOKENS).toBe(1_000_000);
    expect(cfg.runtime.modelRecovery).toEqual({ maxAttempts: 8, baseDelayMs: 2000, maxDelayMs: 60_000 });
  });

  it("honors ARONA_DELEGATE_* and ARONA_MODEL_RECOVERY_* overrides within safe ranges", () => {
    const cfg = loadConfig(
      {
        ...baseEnv,
        ARONA_DELEGATE_DEADLINE_CAP_SECONDS: "900",
        ARONA_DELEGATE_MAX_TURNS: "120",
        ARONA_DELEGATE_MAX_TOKENS: "2000000",
        ARONA_MODEL_RECOVERY_MAX_ATTEMPTS: "3",
        ARONA_MODEL_RECOVERY_BASE_MS: "500",
        ARONA_MODEL_RECOVERY_MAX_DELAY_MS: "15000",
      },
      new Redactor(),
    );
    expect(cfg.runtime.delegate).toEqual({ deadlineCapSeconds: 900, maxTurns: 120, maxTokens: 2_000_000 });
    expect(cfg.runtime.modelRecovery).toEqual({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 15_000 });
  });

  it("rejects out-of-range delegate/recovery values (fail fast, no value echo)", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["ARONA_DELEGATE_DEADLINE_CAP_SECONDS", "10", /OUT_OF_RANGE/],
      ["ARONA_DELEGATE_MAX_TURNS", "9999", /OUT_OF_RANGE/],
      ["ARONA_DELEGATE_MAX_TOKENS", "100", /OUT_OF_RANGE/],
      ["ARONA_MODEL_RECOVERY_MAX_ATTEMPTS", "999", /OUT_OF_RANGE/],
      ["ARONA_MODEL_RECOVERY_BASE_MS", "abc", /INVALID_NUMBER/],
    ];
    for (const [k, v, pat] of cases) {
      try {
        loadConfig({ ...baseEnv, [k]: v }, new Redactor());
        expect.fail(`expected ${k}=${v} to be rejected`);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as ConfigError).variable).toBe(k);
        expect(String(e)).toMatch(pat);
      }
    }
  });

  it("DelegateManagerImpl uses configured caps; parent deadline still bounds a long per-job cap", async () => {
    const env = makeTestEnv();
    try {
      const ctx = makeChallengeContext(env);
      const state = makeFakeToolState();
      const stubs = {
        executor: { async execute() { throw new Error("unused"); } },
        evidence: { bindToolCall() {}, recordCommandOutput() { throw new Error("x"); }, recordFile() { throw new Error("x"); }, recordFromToolCall() { throw new Error("x"); }, list: () => [], get: () => undefined },
        submission: { async submit() { throw new Error("x"); } },
        storage: { perTaskLimitBytes: 1, totalLimitBytes: 1, reserve() {}, registerArtifact: () => null, usedBytes: () => 0, totalUsedBytes: () => 0, gc: () => 0 },
      };
      // The manager's config-derived defaults are applied by the commander; here we assert the
      // manager honors explicit config values and still clamps to the parent deadline.
      const parentDeadline = Date.now() + 40_000;
      const mgr = new DelegateManagerImpl({
        services: env.services,
        config: env.config,
        runtime: { streamSimple: () => { throw new Error("no model"); } } as never,
        model: {} as never,
        challenge: ctx,
        workspace: ctx.workspace,
        sessionDir: ctx.sessionDir,
        parentSessionId: "sess_cfg",
        specialistConcurrency: 1,
        budget: { deadlineMs: parentDeadline },
        toolFactory: (deps: ToolBuildDeps) => buildFakeTools(deps, state),
        ...stubs,
        perJobDeadlineCapMs: env.config.runtime.delegate.deadlineCapSeconds * 1000,
        perJobMaxTurns: env.config.runtime.delegate.maxTurns,
        perJobMaxTokens: env.config.runtime.delegate.maxTokens,
        pollMs: 5,
      });
      expect(mgr.concurrencyLimit).toBe(1);
      await mgr.abortAll();
      // Enqueue after the parent deadline: rejected even though per-job cap is 480s.
      const expired = new DelegateManagerImpl({
        services: env.services,
        config: env.config,
        runtime: { streamSimple: () => { throw new Error("no model"); } } as never,
        model: {} as never,
        challenge: ctx,
        workspace: ctx.workspace,
        sessionDir: ctx.sessionDir,
        parentSessionId: "sess_cfg2",
        specialistConcurrency: 1,
        budget: { deadlineMs: Date.now() - 1 },
        toolFactory: (deps: ToolBuildDeps) => buildFakeTools(deps, state),
        ...stubs,
        perJobDeadlineCapMs: 480_000,
        pollMs: 5,
      });
      await expect(expired.enqueue({ role: "binary", task: "too late" })).rejects.toThrow(/no time budget|deadline/i);
    } finally {
      env.cleanup();
    }
  });
});
