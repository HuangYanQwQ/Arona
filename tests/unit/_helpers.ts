/**
 * Shared test helpers (offline, deterministic, no real secrets).
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type AronaConfig, type Env } from "../../src/config.js";
import { Logger, type LogRecord } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { AronaDb, randomId } from "../../src/state/db.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import type { AronaServices, ChallengeContext, WorkspaceLayout } from "../../src/contracts.js";
import type { NormalizedChallenge } from "../../src/types.js";

export const TEST_PROMPT_TOKEN = "unit-test-prompt-secret-value-0123456789";
export const TEST_MODEL_KEY = "unit-test-model-key-value-abcdefghij";

export interface TestEnv {
  dir: string;
  stateDir: string;
  workspaceDir: string;
  config: AronaConfig;
  db: AronaDb;
  redactor: Redactor;
  logs: LogRecord[];
  logger: Logger;
  services: AronaServices;
  cleanup(): void;
}

export function makeEnv(overrides: Env = {}, configOverrides: { perTaskStorageMb?: number; totalStorageMb?: number; commandTimeoutSeconds?: number } = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "arona-test-"));
  const stateDir = join(dir, "state");
  const workspaceDir = join(dir, "work");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const env: Env = {
    BENCHMARK_BASE_URL: "https://benchmark.invalid/api",
    BENCHMARK_TOKEN: TEST_PROMPT_TOKEN,
    LLM_API_BASE: "https://llm.invalid/v1",
    LLM_API_KEY: TEST_MODEL_KEY,
    LLM_MODEL: "test-model",
    ARONA_STATE_DIR: stateDir,
    ARONA_WORKSPACE_DIR: workspaceDir,
    ARONA_ALLOW_NONROOT_DEV: "1",
    ARONA_LOG_LEVEL: "silent",
    ARONA_PER_TASK_STORAGE_MB: String(configOverrides.perTaskStorageMb ?? 64),
    ARONA_TOTAL_STORAGE_MB: String(configOverrides.totalStorageMb ?? 256),
    ARONA_COMMAND_TIMEOUT_SECONDS: String(configOverrides.commandTimeoutSeconds ?? 90),
    ...overrides,
  };
  const redactor = new Redactor();
  const config = loadConfig(env, redactor);
  const logs: LogRecord[] = [];
  const logger = new Logger({ level: "silent", redactor, sink: (r) => logs.push(r) });
  const db = AronaDb.open(join(stateDir, "state.sqlite"));
  const runId = randomId("run-");
  const benchmark = new BenchmarkClient({
    baseUrl: config.benchmark.baseUrl,
    token: config.benchmark.token,
    apiPrefix: config.benchmark.apiPrefix,
    requestTimeoutMs: 1000,
    fetchImpl: (async () => new Response("[]", { status: 200 })) as unknown as typeof fetch,
  });
  const services: AronaServices = {
    config,
    db,
    logger,
    redactor,
    benchmark,
    runId,
  };
  return {
    dir,
    stateDir,
    workspaceDir,
    config,
    db,
    redactor,
    logs,
    logger,
    services,
    cleanup() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export function makeChallengeContext(
  env: TestEnv,
  opts: { challengeId?: string; uniqueCode?: string; deadlineMs?: number; flagsTotal?: number | null; flagsCorrect?: number | null } = {},
): ChallengeContext {
  const challengeId = opts.challengeId ?? randomId("ch-");
  const root = join(env.workspaceDir, "challenges", challengeId);
  const workspace: WorkspaceLayout = {
    root,
    scratch: join(root, "scratch"),
    artifacts: join(root, "artifacts"),
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    logs: join(env.stateDir, "logs", "challenges", challengeId),
  };
  for (const d of [workspace.root, workspace.scratch, workspace.artifacts, workspace.home, workspace.tmp, workspace.logs]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const challenge: NormalizedChallenge = {
    uniqueCode: opts.uniqueCode ?? `unique-${challengeId}`,
    name: "Unit Test Challenge",
    descriptionText: "A local unit-test challenge description.",
    rawPublic: { unique_code: opts.uniqueCode ?? `unique-${challengeId}`, name: "Unit Test Challenge" },
    isCompleted: false,
    flagsTotal: opts.flagsTotal === undefined ? 1 : opts.flagsTotal,
    flagsCorrect: opts.flagsCorrect === undefined ? 0 : opts.flagsCorrect,
    containerStatus: "running",
    addresses: ["http://127.0.0.1:1"],
  };
  return {
    runId: env.services.runId,
    challengeId,
    challenge,
    workspace,
    sessionDir: join(env.stateDir, "sessions", challengeId),
    deadlineMs: opts.deadlineMs ?? Date.now() + 60 * 60 * 1000,
    toolUid: 1000,
    toolGid: 1000,
  };
}
