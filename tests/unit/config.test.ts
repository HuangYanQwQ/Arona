import { describe, it, expect } from "vitest";
import { loadConfig, ConfigError, checkEnv } from "../../src/config.js";
import { Redactor, SecretString } from "../../src/state/redact.js";

const baseEnv = {
  BENCHMARK_BASE_URL: "https://bench.example.invalid",
  BENCHMARK_TOKEN: "bench-secret-token-abcdef123456",
  LLM_API_BASE: "https://llm.example.invalid/v1",
  LLM_API_KEY: "sk-test-secret-key-abcdef1234567890",
  LLM_MODEL: "test-model",
};

describe("config loading", () => {
  it("loads with defaults and masks secrets", () => {
    const r = new Redactor();
    const cfg = loadConfig(baseEnv, r);
    expect(cfg.benchmark.baseUrl).toBe("https://bench.example.invalid");
    expect(cfg.benchmark.apiPrefix).toBe("/openapi/v1");
    expect(cfg.model.reasoningEffort).toBe("max");
    expect(cfg.model.contextWindow).toBe(1_000_000);
    expect(cfg.model.maxTokens).toBe(384_000);
    expect(cfg.runtime.taskConcurrency).toBe(2);
    expect(cfg.runtime.specialistConcurrency).toBe(2);
    expect(cfg.runtime.modelConcurrency).toBe(4);
    expect(cfg.runtime.commandTimeoutSeconds).toBe(90);
    expect(cfg.runtime.maxOutputBytes).toBe(65536);
    expect(cfg.runtime.perTaskStorageMb).toBe(512);
    expect(cfg.runtime.totalStorageMb).toBe(12288);
    expect(cfg.runtime.stateDir).toBe("/var/lib/arona");
    expect(cfg.isolation.toolUid).toBe(10002);
    // secret never leaks via stringification
    expect(JSON.stringify(cfg)).not.toContain("bench-secret-token");
    expect(JSON.stringify(cfg)).not.toContain("sk-test-secret");
    expect(String(cfg.benchmark.token)).toBe("[REDACTED]");
    expect(r.containsSecret(JSON.stringify(cfg))).toBe(false);
  });

  it("reports MISSING variable by name without values", () => {
    const env = { ...baseEnv, BENCHMARK_TOKEN: undefined };
    expect(() => loadConfig(env, new Redactor())).toThrowError(ConfigError);
    try {
      loadConfig(env, new Redactor());
    } catch (e) {
      expect((e as ConfigError).variable).toBe("BENCHMARK_TOKEN");
      expect((e as ConfigError).reasonCode).toBe("MISSING");
      expect(String(e)).not.toContain("sk-test");
    }
  });

  it("rejects userinfo in URLs", () => {
    expect(() => loadConfig({ ...baseEnv, BENCHMARK_BASE_URL: "https://u:p@bench.example.invalid" }, new Redactor())).toThrowError(/USERINFO_NOT_ALLOWED/);
  });

  it("rejects query strings in URLs", () => {
    expect(() => loadConfig({ ...baseEnv, LLM_API_BASE: "https://llm.example.invalid/v1?key=abc" }, new Redactor())).toThrowError(/INVALID_URL/);
  });

  it("rejects forbidden state paths", () => {
    expect(() => loadConfig({ ...baseEnv, ARONA_STATE_DIR: "/proc/x" }, new Redactor())).toThrowError(/FORBIDDEN_PATH/);
    expect(() => loadConfig({ ...baseEnv, ARONA_WORKSPACE_DIR: "/sys" }, new Redactor())).toThrowError(/FORBIDDEN_PATH/);
  });

  it("rejects out-of-range concurrency and storage", () => {
    expect(() => loadConfig({ ...baseEnv, ARONA_TASK_CONCURRENCY: "9" }, new Redactor())).toThrowError(ConfigError);
    expect(() => loadConfig({ ...baseEnv, ARONA_TOTAL_STORAGE_MB: "20480" }, new Redactor())).toThrowError(/OUT_OF_RANGE/);
    expect(() => loadConfig({ ...baseEnv, LLM_MAX_OUTPUT_TOKENS: "384001" }, new Redactor())).toThrowError(/OUT_OF_RANGE/);
  });

  it("rejects invalid thinking enum and non-numeric", () => {
    expect(() => loadConfig({ ...baseEnv, LLM_REASONING_EFFORT: "extreme" }, new Redactor())).toThrowError(/INVALID_ENUM/);
    expect(() => loadConfig({ ...baseEnv, ARONA_COMMAND_TIMEOUT_SECONDS: "abc" }, new Redactor())).toThrowError(/INVALID_NUMBER/);
  });

  it("accepts explicit OPENAI aliases", () => {
    const env = { ...baseEnv, LLM_API_BASE: undefined, LLM_API_KEY: undefined, OPENAI_BASE_URL: "https://alias.example.invalid/v1", OPENAI_API_KEY: "alias-key-1234567890" };
    const cfg = loadConfig(env, new Redactor());
    expect(cfg.model.baseUrl).toBe("https://alias.example.invalid/v1");
    expect(cfg.model.apiKey.revealForTrustedUse()).toBe("alias-key-1234567890");
  });

  it("checkEnv never echoes values and flags missing", () => {
    const rows = checkEnv({ ...baseEnv, BENCHMARK_TOKEN: undefined, LLM_MODEL: "x".repeat(5) });
    const tok = rows.find((r) => r.variable === "BENCHMARK_TOKEN");
    expect(tok?.status).toBe("MISSING");
    expect(JSON.stringify(rows)).not.toContain("bench-secret");
    expect(JSON.stringify(rows)).not.toContain("sk-test");
  });

  it("SecretString does not expose value through inspect or JSON", () => {
    const s = SecretString.fromEnvValue("super-secret-value-123456", "X");
    expect(`${s}`).toBe("[REDACTED]");
    expect(JSON.stringify({ a: s })).toBe('{"a":"[REDACTED]"}');
    expect(require("node:util").inspect(s)).not.toContain("super-secret");
    expect(s.lengthRange()).toBe(">=16");
  });
});
