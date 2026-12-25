/**
 * Shared test helpers for mock/unit tests (integrator-owned).
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AronaDb, randomId } from "../../src/state/db.js";
import { loadConfig, type AronaConfig } from "../../src/config.js";
import { Logger } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";

export const TEST_ENV = {
  BENCHMARK_BASE_URL: "https://benchmark.example.invalid",
  BENCHMARK_TOKEN: "test-benchmark-token-0123456789",
  LLM_API_BASE: "https://llm.example.invalid/v1",
  LLM_API_KEY: "test-llm-key-0123456789abcdef",
  LLM_MODEL: "test-model",
};

export function makeTempDir(prefix = "arona-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export interface TestContext {
  dir: string;
  config: AronaConfig;
  redactor: Redactor;
  logger: Logger;
  db: AronaDb;
  logRecords: Array<Record<string, unknown>>;
  cleanup(): void;
}

export function makeTestContext(envOverrides: Record<string, string | undefined> = {}): TestContext {
  const dir = makeTempDir();
  mkdirSync(join(dir, "work"), { recursive: true });
  const env: Record<string, string | undefined> = {
    ...TEST_ENV,
    ARONA_STATE_DIR: join(dir, "state"),
    ARONA_WORKSPACE_DIR: join(dir, "work"),
    ARONA_LOG_LEVEL: "debug",
    ...envOverrides,
  };
  const redactor = new Redactor();
  const config = loadConfig(env, redactor);
  const logRecords: Array<Record<string, unknown>> = [];
  const logger = new Logger({ level: "debug", redactor, sink: (rec) => logRecords.push(rec as unknown as Record<string, unknown>) });
  const db = AronaDb.open(join(config.runtime.stateDir, "state.sqlite"));
  return {
    dir,
    config,
    redactor,
    logger,
    db,
    logRecords,
    cleanup: () => {
      db.close();
      cleanupDir(dir);
    },
  };
}

export function makeClient(ctx: TestContext, baseUrl: string, fetchImpl?: typeof fetch, extra: Partial<ConstructorParameters<typeof BenchmarkClient>[0]> = {}): BenchmarkClient {
  return new BenchmarkClient({
    baseUrl,
    token: ctx.config.benchmark.token,
    apiPrefix: "/openapi/v1",
    requestTimeoutMs: 5000,
    fetchImpl,
    retryBaseMs: 1,
    maxRetries: 2,
    sleep: async () => {},
    random: () => 0.5,
    userAgentVersion: "0.1.0-test",
    ...extra,
  });
}

export { randomId };
