/**
 * Test fixtures shared by worker-B unit/mock tests: temp state/workspace dirs, config,
 * AronaServices with a real in-memory SQLite DB and a BenchmarkClient pointed at a mock URL.
 * Never contains real secrets (all values are obvious test placeholders).
 */
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type AronaConfig } from "../../src/config.js";
import { Logger, type LogRecord } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { AronaDb } from "../../src/state/db.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import type { AronaServices, ChallengeContext, WorkspaceLayout } from "../../src/contracts.js";
import type { NormalizedChallenge } from "../../src/types.js";

export const TEST_LLM_KEY = "test-key-Placeholder-0123456789abcdef";
export const TEST_BENCH_TOKEN = "test-benchmark-token-placeholder-xyz";

export interface TestEnv {
  dir: string;
  stateDir: string;
  workspaceDir: string;
  sessionsDir: string;
  redactor: Redactor;
  config: AronaConfig;
  db: AronaDb;
  logger: Logger;
  logs: LogRecord[];
  services: AronaServices;
  cleanup(): void;
}

export function makeTestEnv(opts: { envOverrides?: Record<string, string>; modelBaseUrl?: string; benchmarkBaseUrl?: string } = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "arona-wb-test-"));
  const stateDir = join(dir, "state");
  const workspaceDir = join(dir, "work");
  const sessionsDir = join(stateDir, "sessions");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const redactor = new Redactor();
  const env: Record<string, string> = {
    BENCHMARK_BASE_URL: opts.benchmarkBaseUrl ?? "http://127.0.0.1:9",
    BENCHMARK_TOKEN: TEST_BENCH_TOKEN,
    LLM_API_BASE: opts.modelBaseUrl ?? "http://127.0.0.1:1/v1",
    LLM_API_KEY: TEST_LLM_KEY,
    LLM_MODEL: "test-model",
    LLM_REASONING_EFFORT: "max",
    ARONA_STATE_DIR: stateDir,
    ARONA_WORKSPACE_DIR: workspaceDir,
    ARONA_LOG_LEVEL: "silent",
    ARONA_RUN_TIMEOUT_SECONDS: "3600",
    ARONA_SPECIALIST_CONCURRENCY: "2",
    ...(opts.envOverrides ?? {}),
  };
  const config = loadConfig(env, redactor);
  const logs: LogRecord[] = [];
  const logger = new Logger({ level: "debug", redactor, sink: (r) => logs.push(r) });
  const db = AronaDb.open(":memory:");
  const runId = "run_test";
  db.createRun(runId, { test: true });
  const benchmark = new BenchmarkClient({
    baseUrl: config.benchmark.baseUrl,
    token: config.benchmark.token,
    apiPrefix: config.benchmark.apiPrefix,
    requestTimeoutMs: 2000,
    sleep: async () => {},
    retryBaseMs: 1,
    maxRetries: 0,
  });
  const services: AronaServices = { config, db, logger, redactor, benchmark, runId };
  return {
    dir,
    stateDir,
    workspaceDir,
    sessionsDir,
    redactor,
    config,
    db,
    logger,
    logs,
    services,
    cleanup() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function makeChallengeContext(
  env: TestEnv,
  opts: {
    uniqueCode?: string;
    challengeId?: string;
    name?: string;
    description?: string;
    addresses?: string[];
    flagsTotal?: number | null;
    deadlineMs?: number;
  } = {},
): ChallengeContext {
  const uniqueCode = opts.uniqueCode ?? "task_alpha";
  const challengeId = opts.challengeId ?? `ch_${uniqueCode}`;
  const challengeRoot = join(env.workspaceDir, env.services.runId, challengeId);
  const workspace: WorkspaceLayout = {
    root: challengeRoot,
    scratch: join(challengeRoot, "scratch"),
    artifacts: join(challengeRoot, "artifacts"),
    home: join(challengeRoot, "home"),
    tmp: join(challengeRoot, "tmp"),
    logs: join(env.stateDir, "logs", env.services.runId, challengeId),
  };
  const sessionDir = join(env.sessionsDir, challengeId);
  for (const d of [workspace.root, workspace.scratch, workspace.artifacts, workspace.home, workspace.tmp, workspace.logs, sessionDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const challenge: NormalizedChallenge = {
    uniqueCode,
    name: opts.name ?? "Test Challenge",
    descriptionText: opts.description ?? "A generic self-hosted test challenge.",
    rawPublic: { unique_code: uniqueCode },
    isCompleted: false,
    flagsTotal: opts.flagsTotal === undefined ? 1 : opts.flagsTotal,
    flagsCorrect: 0,
    containerStatus: "running",
    addresses: opts.addresses ?? ["http://127.0.0.1:8080"],
  };
  env.db.upsertChallenge(env.services.runId, uniqueCode, challenge.rawPublic, challenge.flagsTotal, challenge.flagsCorrect);
  env.db.updateChallengeStatus(env.services.runId, uniqueCode, "ACTIVE", { addresses: challenge.addresses });
  return {
    runId: env.services.runId,
    challengeId,
    challenge,
    workspace,
    sessionDir,
    deadlineMs: opts.deadlineMs ?? Date.now() + 120_000,
    toolUid: process.getuid?.() ?? 1000,
    toolGid: process.getgid?.() ?? 1000,
  };
}
