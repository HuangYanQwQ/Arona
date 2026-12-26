import { SecretString, defaultRedactor, type Redactor } from "./state/redact.js";

export type ConfigErrorReason =
  | "MISSING"
  | "EMPTY"
  | "INVALID_URL"
  | "USERINFO_NOT_ALLOWED"
  | "UNSUPPORTED_SCHEME"
  | "INVALID_NUMBER"
  | "OUT_OF_RANGE"
  | "INVALID_ENUM"
  | "FORBIDDEN_PATH"
  | "NOT_ABSOLUTE";

export class ConfigError extends Error {
  readonly variable: string;
  readonly reasonCode: ConfigErrorReason;
  readonly detail?: string;

  constructor(variable: string, reasonCode: ConfigErrorReason, detail?: string) {
    super(`Config error: ${variable} ${reasonCode}${detail ? ` (${detail})` : ""}`);
    this.name = "ConfigError";
    this.variable = variable;
    this.reasonCode = reasonCode;
    this.detail = detail;
  }
}

export type ThinkingLevelName = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const THINKING_LEVELS: readonly ThinkingLevelName[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface BenchmarkConfig {
  baseUrl: string;
  token: SecretString;
  apiPrefix: string;
  requestTimeoutMs: number;
}

export interface ModelConfig {
  baseUrl: string;
  apiKey: SecretString;
  id: string;
  reasoningEffort: ThinkingLevelName;
  contextWindow: number;
  maxTokens: number;
}

export interface ModelRecoveryConfig {
  /** Max recovery attempts after a recoverable model-layer error (0 disables recovery). */
  maxAttempts: number;
  /** Base exponential backoff delay (ms). */
  baseDelayMs: number;
  /** Cap for backoff delay (ms). */
  maxDelayMs: number;
}

export interface DelegateConfig {
  /** Per-specialist wall-clock cap (seconds); also bounded by the parent task deadline. */
  deadlineCapSeconds: number;
  /** Per-specialist turn cap. */
  maxTurns: number;
  /** Per-specialist token cap (input + output). */
  maxTokens: number;
}

export interface RuntimeConfig {
  stateDir: string;
  workspaceDir: string;
  runTimeoutSeconds: number;
  taskConcurrency: number;
  specialistConcurrency: number;
  modelConcurrency: number;
  commandTimeoutSeconds: number;
  maxOutputBytes: number;
  perTaskStorageMb: number;
  totalStorageMb: number;
  logLevel: "debug" | "info" | "warn" | "error" | "silent";
  extraBody: Record<string, unknown> | undefined;
  modelRecovery: ModelRecoveryConfig;
  delegate: DelegateConfig;
}

export interface IsolationConfig {
  toolUidMin: number;
  toolUidMax: number;
  toolUid: number;
  toolGid: number;
  allowNonRootDev: boolean;
}

export interface AronaConfig {
  benchmark: BenchmarkConfig;
  model: ModelConfig;
  runtime: RuntimeConfig;
  isolation: IsolationConfig;
}

export type Env = Record<string, string | undefined>;

const HARD_MAX_OUTPUT_TOKENS = 384_000;
const MAX_TOTAL_STORAGE_MB = 18_432; // strictly under 20 GiB (20,480 MiB), safety margin
const FORBIDDEN_ROOTS = ["/proc", "/sys", "/dev"];

function parseUrl(variable: string, raw: string | undefined, required: boolean): string {
  if (raw === undefined || raw === "") {
    if (required) throw new ConfigError(variable, "MISSING");
    return "";
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(variable, "INVALID_URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(variable, "UNSUPPORTED_SCHEME");
  if (u.username || u.password) throw new ConfigError(variable, "USERINFO_NOT_ALLOWED");
  if (u.search) throw new ConfigError(variable, "INVALID_URL", "query-not-allowed");
  // Strip trailing slashes from pathname; keep base without trailing slash.
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

function isForbiddenPath(p: string): boolean {
  return FORBIDDEN_ROOTS.some((root) => p === root || p.startsWith(`${root}/`));
}

function parseAbsolutePath(variable: string, raw: string | undefined, fallback: string): string {
  const value = raw === undefined || raw === "" ? fallback : raw;
  if (!value.startsWith("/")) throw new ConfigError(variable, "NOT_ABSOLUTE");
  const normalized = value.replace(/\/+$/, "") || "/";
  if (isForbiddenPath(normalized)) throw new ConfigError(variable, "FORBIDDEN_PATH");
  return normalized;
}

function parseIntStrict(
  variable: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^-?\d+$/.test(raw.trim())) throw new ConfigError(variable, "INVALID_NUMBER");
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(variable, "OUT_OF_RANGE", `${min}..${max}`);
  return n;
}

function parseEnum<T extends string>(
  variable: string,
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (raw === undefined || raw === "") return fallback;
  if (!allowed.includes(raw as T)) throw new ConfigError(variable, "INVALID_ENUM", allowed.join("|"));
  return raw as T;
}

function requireString(variable: string, raw: string | undefined): string {
  if (raw === undefined) throw new ConfigError(variable, "MISSING");
  if (raw.trim() === "") throw new ConfigError(variable, "EMPTY");
  return raw;
}

/**
 * Load configuration strictly from the supplied environment object.
 * Never reads process.env implicitly; never echoes values in errors.
 */
export function loadConfig(env: Env, redactor: Redactor = defaultRedactor): AronaConfig {
  const benchmarkBaseUrl = parseUrl("BENCHMARK_BASE_URL", env.BENCHMARK_BASE_URL, true);
  const benchmarkTokenRaw = requireString("BENCHMARK_TOKEN", env.BENCHMARK_TOKEN);
  const apiPrefixRaw = env.ARONA_BENCHMARK_API_PREFIX ?? "/openapi/v1";
  if (!apiPrefixRaw.startsWith("/")) throw new ConfigError("ARONA_BENCHMARK_API_PREFIX", "INVALID_URL", "must-start-with-slash");
  const apiPrefix = apiPrefixRaw.replace(/\/+$/, "") || "/";

  // Model config: explicit compat aliases only at this layer.
  const modelBaseRaw = env.LLM_API_BASE ?? env.OPENAI_BASE_URL;
  const modelBaseUrl = parseUrl("LLM_API_BASE", modelBaseRaw, true);
  const modelKeyRaw = env.LLM_API_KEY ?? env.OPENAI_API_KEY;
  const modelKey = requireString("LLM_API_KEY", modelKeyRaw);
  const modelId = requireString("LLM_MODEL", env.LLM_MODEL);

  const reasoningEffort = parseEnum("LLM_REASONING_EFFORT", env.LLM_REASONING_EFFORT, THINKING_LEVELS, "max");
  const contextWindow = parseIntStrict("LLM_CONTEXT_WINDOW", env.LLM_CONTEXT_WINDOW, 1_000_000, 1_024, 4_000_000);
  const maxTokens = parseIntStrict("LLM_MAX_OUTPUT_TOKENS", env.LLM_MAX_OUTPUT_TOKENS, HARD_MAX_OUTPUT_TOKENS, 1, HARD_MAX_OUTPUT_TOKENS);

  const stateDir = parseAbsolutePath("ARONA_STATE_DIR", env.ARONA_STATE_DIR, "/var/lib/arona");
  const workspaceDir = parseAbsolutePath("ARONA_WORKSPACE_DIR", env.ARONA_WORKSPACE_DIR, "/var/lib/arona/work");
  if (workspaceDir === stateDir) throw new ConfigError("ARONA_WORKSPACE_DIR", "FORBIDDEN_PATH", "equals-state-dir");

  const runTimeoutSeconds = parseIntStrict("ARONA_RUN_TIMEOUT_SECONDS", env.ARONA_RUN_TIMEOUT_SECONDS, 3600, 1, 7 * 24 * 3600);
  const taskConcurrency = parseIntStrict("ARONA_TASK_CONCURRENCY", env.ARONA_TASK_CONCURRENCY, 2, 1, 3);
  const specialistConcurrency = parseIntStrict("ARONA_SPECIALIST_CONCURRENCY", env.ARONA_SPECIALIST_CONCURRENCY, 2, 0, 4);
  const modelConcurrency = parseIntStrict("ARONA_MODEL_CONCURRENCY", env.ARONA_MODEL_CONCURRENCY, 4, 1, 8);
  const commandTimeoutSeconds = parseIntStrict("ARONA_COMMAND_TIMEOUT_SECONDS", env.ARONA_COMMAND_TIMEOUT_SECONDS, 90, 1, 600);
  const maxOutputBytes = parseIntStrict("ARONA_MAX_OUTPUT_BYTES", env.ARONA_MAX_OUTPUT_BYTES, 65_536, 1, 1_048_576);
  const perTaskStorageMb = parseIntStrict("ARONA_PER_TASK_STORAGE_MB", env.ARONA_PER_TASK_STORAGE_MB, 512, 1, 10_240);
  const totalStorageMb = parseIntStrict("ARONA_TOTAL_STORAGE_MB", env.ARONA_TOTAL_STORAGE_MB, 12_288, 1, MAX_TOTAL_STORAGE_MB);
  if (perTaskStorageMb > totalStorageMb) throw new ConfigError("ARONA_PER_TASK_STORAGE_MB", "OUT_OF_RANGE", ">total");

  const logLevel = parseEnum("ARONA_LOG_LEVEL", env.ARONA_LOG_LEVEL, ["debug", "info", "warn", "error", "silent"] as const, "info");

  // Model-layer transient error recovery (commander loop). Defaults are conservative: a
  // handful of attempts with exponential backoff bounded by the task deadline.
  const modelRecovery: ModelRecoveryConfig = {
    maxAttempts: parseIntStrict("ARONA_MODEL_RECOVERY_MAX_ATTEMPTS", env.ARONA_MODEL_RECOVERY_MAX_ATTEMPTS, 8, 0, 64),
    baseDelayMs: parseIntStrict("ARONA_MODEL_RECOVERY_BASE_MS", env.ARONA_MODEL_RECOVERY_BASE_MS, 2000, 0, 600_000),
    maxDelayMs: parseIntStrict("ARONA_MODEL_RECOVERY_MAX_DELAY_MS", env.ARONA_MODEL_RECOVERY_MAX_DELAY_MS, 60_000, 0, 600_000),
  };

  // Specialist delegate caps (depth 1, queue/concurrency limits remain enforced separately).
  const delegate: DelegateConfig = {
    deadlineCapSeconds: parseIntStrict("ARONA_DELEGATE_DEADLINE_CAP_SECONDS", env.ARONA_DELEGATE_DEADLINE_CAP_SECONDS, 480, 30, 3600),
    maxTurns: parseIntStrict("ARONA_DELEGATE_MAX_TURNS", env.ARONA_DELEGATE_MAX_TURNS, 60, 5, 400),
    maxTokens: parseIntStrict("ARONA_DELEGATE_MAX_TOKENS", env.ARONA_DELEGATE_MAX_TOKENS, 1_000_000, 50_000, 12_000_000),
  };

  let extraBody: Record<string, unknown> | undefined;
  if (env.LLM_EXTRA_BODY !== undefined && env.LLM_EXTRA_BODY !== "") {
    try {
      const parsed: unknown = JSON.parse(env.LLM_EXTRA_BODY);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not-object");
      }
      extraBody = parsed as Record<string, unknown>;
    } catch {
      throw new ConfigError("LLM_EXTRA_BODY", "INVALID_NUMBER", "invalid-json");
    }
  }

  const toolUidMin = parseIntStrict("ARONA_TOOL_UID_MIN", env.ARONA_TOOL_UID_MIN, 20_000, 2_000, 65_000);
  const toolUidMax = parseIntStrict("ARONA_TOOL_UID_MAX", env.ARONA_TOOL_UID_MAX, 29_999, toolUidMin, 65_000);
  const toolUid = parseIntStrict("ARONA_TOOL_UID", env.ARONA_TOOL_UID, toolUidMin + 1, 2_000, 65_000);
  const toolGid = parseIntStrict("ARONA_TOOL_GID", env.ARONA_TOOL_GID, toolUid, 2_000, 65_000);
  const allowNonRootDev = env.ARONA_ALLOW_NONROOT_DEV === "1";

  const token = SecretString.fromEnvValue(benchmarkTokenRaw, "BENCHMARK_TOKEN");
  const apiKey = SecretString.fromEnvValue(modelKeyRaw, "LLM_API_KEY");
  redactor.registerSecret(token);
  redactor.registerSecret(apiKey);

  return {
    benchmark: { baseUrl: benchmarkBaseUrl, token, apiPrefix, requestTimeoutMs: 20_000 },
    model: { baseUrl: modelBaseUrl, apiKey, id: modelId, reasoningEffort, contextWindow, maxTokens },
    runtime: {
      stateDir,
      workspaceDir,
      runTimeoutSeconds,
      taskConcurrency,
      specialistConcurrency,
      modelConcurrency,
      commandTimeoutSeconds,
      maxOutputBytes,
      perTaskStorageMb,
      totalStorageMb,
      logLevel,
      extraBody,
      modelRecovery,
      delegate,
    },
    isolation: { toolUidMin, toolUidMax, toolUid, toolGid, allowNonRootDev },
  };
}

/** Doctor-style presence check that never throws and never echoes values. */
export interface EnvStatus {
  variable: string;
  status: "SET" | "MISSING" | "INVALID";
  reasonCode?: ConfigErrorReason;
}

export function checkEnv(env: Env): EnvStatus[] {
  const order: Array<{ variable: string; required: boolean }> = [
    { variable: "BENCHMARK_BASE_URL", required: true },
    { variable: "BENCHMARK_TOKEN", required: true },
    { variable: "LLM_API_BASE", required: true },
    { variable: "LLM_API_KEY", required: true },
    { variable: "LLM_MODEL", required: true },
    { variable: "LLM_REASONING_EFFORT", required: false },
    { variable: "LLM_CONTEXT_WINDOW", required: false },
    { variable: "LLM_MAX_OUTPUT_TOKENS", required: false },
    { variable: "ARONA_BENCHMARK_API_PREFIX", required: false },
    { variable: "ARONA_STATE_DIR", required: false },
    { variable: "ARONA_WORKSPACE_DIR", required: false },
    { variable: "ARONA_TOOL_UID", required: false },
    { variable: "ARONA_TOOL_GID", required: false },
    { variable: "ARONA_ALLOW_NONROOT_DEV", required: false },
  ];

  // Validate each present variable in isolation via targeted mini-configs would be noisy;
  // instead call loadConfig and map the first error plus per-variable presence.
  const results: EnvStatus[] = [];
  let failure: ConfigError | undefined;
  try {
    loadConfig(env, { registerSecret: () => {}, redactString: (s: string) => s } as unknown as Redactor);
  } catch (e) {
    if (e instanceof ConfigError) failure = e;
    else throw e;
  }

  for (const { variable } of order) {
    const raw = env[variable];
    if (raw === undefined || raw === "") {
      results.push({ variable, status: "MISSING" });
    } else {
      results.push({ variable, status: "SET" });
    }
  }
  if (failure && failure.variable !== "LLM_API_KEY") {
    // Mark only the offending variable invalid; if it was also absent, keep MISSING.
    const row = results.find((r) => r.variable === failure!.variable);
    if (row) {
      if (row.status === "SET") {
        row.status = "INVALID";
        row.reasonCode = failure.reasonCode;
      } else {
        row.reasonCode = failure.reasonCode;
      }
    } else {
      results.push({ variable: failure.variable, status: "INVALID", reasonCode: failure.reasonCode });
    }
  }
  return results;
}
