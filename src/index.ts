#!/usr/bin/env node
/**
 * Arona CLI: run | doctor | version | mock-e2e (docs/ARCHITECTURE.md §5, §7.1).
 *
 * Security notes:
 * - `doctor` never prints environment values, URLs (with query), tokens or keys.
 * - `run` wires the scheduler with the real commander runner resolved dynamically from
 *   `src/agent/index.ts` so the tool/state layers compile independently of the agent layer.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEnv, loadConfig, ConfigError, type AronaConfig, type Env, type EnvStatus } from "./config.js";
import { Logger } from "./logger.js";
import { defaultRedactor, Redactor } from "./state/redact.js";
import { AronaDb, randomId } from "./state/db.js";
import { BenchmarkClient } from "./benchmark/client.js";
import { Scheduler } from "./controller/scheduler.js";
import { ARONA_VERSION, type JsonObject, type JsonValue } from "./types.js";
import type { AronaServices, ChallengeContext, CommanderOutcome, CommanderRunner } from "./contracts.js";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
};

const REQUIRED_ENV = ["BENCHMARK_BASE_URL", "BENCHMARK_TOKEN", "LLM_API_BASE", "LLM_API_KEY", "LLM_MODEL"] as const;

/** P0 tool commands from ARCHITECTURE.md §9 (versions reported, presence only). */
const P0_TOOL_COMMANDS: Array<{ name: string; args: string[] }> = [
  { name: "curl", args: ["--version"] },
  { name: "jq", args: ["--version"] },
  { name: "nmap", args: ["--version"] },
  { name: "ffuf", args: ["-V"] },
  { name: "nuclei", args: ["-version"] },
  { name: "sqlmap", args: ["--version"] },
  { name: "file", args: ["--version"] },
  { name: "readelf", args: ["--version"] },
  { name: "objdump", args: ["--version"] },
  { name: "strings", args: ["--version"] },
  { name: "gdb", args: ["--version"] },
  { name: "python3", args: ["--version"] },
  { name: "gcc", args: ["--version"] },
  { name: "openssl", args: ["version"] },
  { name: "nc", args: ["-h"] },
  { name: "socat", args: ["-V"] },
  { name: "tmux", args: ["-V"] },
  { name: "aws", args: ["--version"] },
  { name: "kubectl", args: ["version", "--client"] },
];

const PRESENT_ONLY_COMMANDS = [
  "curl", "jq", "nmap", "ffuf", "gobuster", "dirsearch", "nuclei", "sqlmap", "nikto", "whatweb", "wafw00f",
  "file", "readelf", "objdump", "strings", "gdb", "ROPgadget", "ropper", "patchelf", "checksec", "binwalk", "yara",
  "gcc", "make", "nasm", "python3", "openssl", "nc", "socat", "tmux", "git", "openssh-client", "ssh",
  "proxychains4", "redis-cli", "mysql", "psql", "smbclient", "aws", "kubectl",
];

/**
 * Resolve a package's root directory without relying on ESM `require.resolve` conditions
 * (the Pi package's `exports` map has no `require` condition, so createRequire().resolve fails
 * with ERR_PACKAGE_PATH_NOT_EXPORTED). Walk up from this module and from cwd looking for
 * `<dir>/node_modules/<name>/package.json`; works from dist/ and from src/ under tsx alike.
 */
function packageRootFromRequire(moduleName: string): string | undefined {
  const starts = new Set<string>();
  try {
    starts.add(dirname(fileURLToPath(import.meta.url)));
  } catch {
    /* tsx/cjs shim without file URL */
  }
  starts.add(process.cwd());
  for (const start of starts) {
    let dir = resolve(start);
    for (;;) {
      const candidate = join(dir, "node_modules", moduleName, "package.json");
      try {
        accessSync(candidate, constants.R_OK);
        return join(dir, "node_modules", moduleName);
      } catch {
        /* keep walking up */
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

function readPackageVersion(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

export function getPiVersion(): string {
  const fromPkg = readPackageVersion(packageRootFromRequire("@earendil-works/pi-coding-agent"));
  if (fromPkg) return fromPkg;
  try {
    const out = execFileSync("pi", ["--version"], { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" } });
    const m = out.match(/\d+\.\d+\.\d+/);
    if (m) return m[0];
  } catch {
    /* pi CLI unavailable */
  }
  return "unknown";
}

function makeRedactorFromEnv(env: Env): Redactor {
  const redactor = new Redactor();
  for (const key of ["BENCHMARK_TOKEN", "LLM_API_KEY", "OPENAI_API_KEY"]) {
    const v = env[key];
    if (typeof v === "string" && v.length > 0) redactor.registerSecret(v);
  }
  return redactor;
}

function sanitizeVersionLine(line: string): string {
  const first = line.split(/\r?\n/)[0] ?? "";
  // Strip anything that looks like an env assignment or huge blobs; keep short printable text.
  const cleaned = first.replace(/\b(?:[A-Z][A-Z0-9_]{2,})=(?:\S+)/g, "$1=[REDACTED]");
  return cleaned.length > 160 ? `${cleaned.slice(0, 160)}…` : cleaned;
}

function commandExists(name: string, pathEnv: string = process.env.PATH ?? "/usr/bin:/bin"): boolean {
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      /* keep looking */
    }
  }
  return false;
}

function resolveAronaExecPath(env: Env): { path: string; exists: boolean; source: "env" | "default" | "local-build" } {
  if (env.ARONA_EXEC_BIN && env.ARONA_EXEC_BIN.length > 0) {
    return { path: env.ARONA_EXEC_BIN, exists: existsSync(env.ARONA_EXEC_BIN), source: "env" };
  }
  const defaultPath = "/usr/local/bin/arona-exec";
  if (existsSync(defaultPath)) return { path: defaultPath, exists: true, source: "default" };
  const local = resolve(process.cwd(), "crates/arona-exec/target/release/arona-exec");
  if (existsSync(local)) return { path: local, exists: true, source: "local-build" };
  return { path: defaultPath, exists: false, source: "default" };
}

function checkStateDirWritable(env: Env): { writable: boolean; existed: boolean; reason?: string } {
  const stateDir = env.ARONA_STATE_DIR && env.ARONA_STATE_DIR.length > 0 ? env.ARONA_STATE_DIR : "/var/lib/arona";
  try {
    if (!isAbsolute(stateDir)) return { writable: false, existed: false, reason: "NOT_ABSOLUTE" };
    const existed = existsSync(stateDir);
    if (!existed) {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    }
    const st = statSync(stateDir);
    if (!st.isDirectory()) return { writable: false, existed, reason: "NOT_A_DIRECTORY" };
    accessSync(stateDir, constants.W_OK | constants.X_OK);
    return { writable: true, existed };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { writable: false, existed: existsSync(stateDir), reason: typeof code === "string" ? code : "UNAVAILABLE" };
  }
}

function checkPrivilege(env: Env): { euid: number | null; root: boolean; allowNonRootDev: boolean; ok: boolean } {
  let euid: number | null = null;
  try {
    euid = typeof process.geteuid === "function" ? process.geteuid() : null;
  } catch {
    euid = null;
  }
  const root = euid === 0;
  const allowNonRootDev = env.ARONA_ALLOW_NONROOT_DEV === "1";
  return { euid, root, allowNonRootDev, ok: root || allowNonRootDev };
}

function effectiveEnvStatuses(env: Env): EnvStatus[] {
  const statuses = checkEnv(env);
  // Config accepts explicit compat aliases for model base/key; reflect them so doctor agrees with loadConfig.
  if (env.LLM_API_BASE === undefined || env.LLM_API_BASE === "") {
    if (typeof env.OPENAI_BASE_URL === "string" && env.OPENAI_BASE_URL.length > 0) {
      const row = statuses.find((s) => s.variable === "LLM_API_BASE");
      if (row) {
        row.status = "SET";
        delete row.reasonCode;
      }
    }
  }
  if (env.LLM_API_KEY === undefined || env.LLM_API_KEY === "") {
    if (typeof env.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.length > 0) {
      const row = statuses.find((s) => s.variable === "LLM_API_KEY");
      if (row) {
        row.status = "SET";
        delete row.reasonCode;
      }
    }
  }
  return statuses;
}


/**
 * Solve mode: run a single challenge with retry rounds until a soft per-run deadline.
 * Designed for local TSecBench v1 evaluation where a Python SDK wrapper starts the container.
 * Usage: arona solve <unique_code> [--minutes N] [--rounds N] [--gap S]
 */
/** Parse a non-negative integer flag value; invalid input falls back to the default. */
export function parseNonNegativeInt(raw: string, fallback: number): number {
  return /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : fallback;
}

export async function solve(env: Env, argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const redactor = defaultRedactor;
  let code: string | undefined;
  let minutes = 60;
  let rounds = 6;
  let gapSec = 5;
  let prestarted: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--minutes" && argv[i + 1]) { minutes = Math.max(1, parseNonNegativeInt(argv[++i]!, minutes) || minutes); }
    else if (a === "--rounds" && argv[i + 1]) { rounds = Math.max(1, parseNonNegativeInt(argv[++i]!, rounds) || rounds); }
    else if (a === "--gap" && argv[i + 1]) { gapSec = parseNonNegativeInt(argv[++i]!, gapSec); }
    else if (a === "--prestarted" && argv[i + 1]) { prestarted = argv[++i]!.split(",").map((x) => x.trim()).filter(Boolean); }
    else if (!a.startsWith("--") && !code) { code = a; }
  }
  if (!code) {
    io.stderr("arona solve: unique_code required\n");
    io.stderr("usage: arona solve <unique_code> [--minutes N] [--rounds N] [--gap S]\n");
    return 2;
  }
  let config: AronaConfig;
  try {
    config = loadConfig(env, redactor);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.stderr(`config error: ${e.variable} ${e.reasonCode}${e.detail ? ` (${e.detail})` : ""}\n`);
    } else {
      io.stderr("config error: invalid configuration\n");
    }
    return 1;
  }
  const runSeconds = Math.max(60, minutes * 60);
  const logger = new Logger({ level: config.runtime.logLevel, redactor });
  const runId = randomId("run-");
  let db: AronaDb | undefined;
  let scheduler: Scheduler | undefined;
  try {
    ensureStateDirs(config);
    db = AronaDb.open(join(config.runtime.stateDir, "state.sqlite"));
    const services: AronaServices = {
      config, db, logger: logger.child({ runId }), redactor, benchmark: undefined as unknown as BenchmarkClient, runId,
    };
    const benchmark = new BenchmarkClient({
      baseUrl: config.benchmark.baseUrl,
      token: config.benchmark.token,
      apiPrefix: config.benchmark.apiPrefix,
      requestTimeoutMs: config.benchmark.requestTimeoutMs,
    });
    services.benchmark = benchmark;
    const agentMod = await loadAgentModule();
    if (!agentMod || typeof agentMod.createCommanderRunner !== "function") {
      io.stderr("arona: agent layer not available; cannot solve\n");
      return 1;
    }
    const commander = agentMod.createCommanderRunner({ services, config, logger: logger.child({ runId }) });
    scheduler = new Scheduler(
      { config: { ...config, runtime: { ...config.runtime, runTimeoutSeconds: runSeconds } }, db, logger: logger.child({ runId }), benchmark, commander, runId },
      {
        onlyUniqueCode: code,
        retryUnfinished: true,
        maxRoundsPerChallenge: rounds,
        taskMaxSeconds: Math.max(60, Math.floor(runSeconds * 0.9)),
        roundGapMs: gapSec * 1000,
        ...(prestarted ? { prestartedAddresses: prestarted } : {}),
      },
    );
    const controller = new AbortController();
    let userAborted = false;
    const onSignal = (sig: NodeJS.Signals): void => {
      userAborted = true;
      logger.warn("signal received; aborting solve", { signal: sig });
      scheduler?.abort();
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    let result;
    try {
      result = await scheduler.run(controller.signal);
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    let completed = false;
    let flagsCorrect: number | null = null;
    let flagsTotal: number | null = null;
    try {
      const fresh = await benchmark.listChallenges();
      const row = fresh.challenges.find((c) => c.uniqueCode === code);
      if (row) {
        completed = row.isCompleted;
        flagsCorrect = row.flagsCorrect;
        flagsTotal = row.flagsTotal;
      }
    } catch {
      /* best effort */
    }
    const summary: JsonObject = {
      runId,
      mode: "solve",
      uniqueCode: code,
      runStatus: result.status,
      completed,
      flagsCorrect,
      flagsTotal,
      userAborted,
      tasks: result.tasks.map((t) => ({
        uniqueCode: t.uniqueCode,
        status: t.status,
        flagsAccepted: t.flagsAccepted,
        flagsSubmitted: t.flagsSubmitted,
        summary: redactor.redactString(t.summary ?? ""),
        ...(t.error ? { error: redactor.redactString(t.error) } : {}),
      })) as unknown as JsonValue,
      capacityBackoffCount: result.capacityBackoffCount,
      ...(result.error ? { error: redactor.redactString(result.error) } : {}),
    };
    io.stdout(JSON.stringify(redactor.redactValue(summary), null, 2) + "\n");
    try { await commander.dispose?.(); } catch { /* ignore */ }
    if (result.status === "auth_failed" || result.status === "prefix_unavailable") return 1;
    if (completed) return 0;
    if (result.status === "completed" && result.tasks.some((t) => t.flagsAccepted > 0)) return 0;
    return userAborted ? 0 : 1;
  } catch (e) {
    io.stderr(`arona: solve failed: ${redactor.redactString(redactorMessage(e))}\n`);
    return 1;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export async function doctor(env: Env, args: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const redactor = makeRedactorFromEnv(env);
  const jsonMode = args.includes("--json");
  const checkTools = args.includes("--tools");
  const checkBenchmark = args.includes("--benchmark");

  const envStatuses = effectiveEnvStatuses(env);
  const envOk = REQUIRED_ENV.every((v) => {
    const row = envStatuses.find((s) => s.variable === v);
    return row !== undefined && row.status === "SET";
  }) && envStatuses.every((s) => s.status !== "INVALID");

  // Binaries
  const nodePresent = existsSync(process.execPath);
  let nodeVersion = "unknown";
  try {
    nodeVersion = process.version;
  } catch {
    /* ignore */
  }
  const lookupPath = env.PATH && env.PATH.length > 0 ? env.PATH : (process.env.PATH ?? "/usr/bin:/bin");
  const piPresent = commandExists("pi", lookupPath);
  let piVersion = "unknown";
  if (piPresent) {
    try {
      const out = execFileSync("pi", ["--version"], { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: lookupPath, LANG: "C.UTF-8" } });
      piVersion = sanitizeVersionLine(out) || "unknown";
    } catch {
      piVersion = "unavailable";
    }
  }
  const aronaExec = resolveAronaExecPath(env);
  const binaries: Array<{ name: string; present: boolean; version?: string }> = [
    { name: "node", present: nodePresent, version: nodeVersion },
    { name: "pi", present: piPresent, ...(piPresent ? { version: piVersion } : {}) },
    { name: "arona-exec", present: aronaExec.exists },
  ];

  // Tool command presence
  const toolCommands = PRESENT_ONLY_COMMANDS.map((name) => ({ name, present: commandExists(name, lookupPath) }));

  // State dir + privilege
  const stateDir = checkStateDirWritable(env);
  const privilege = checkPrivilege(env);

  const report: Record<string, unknown> = {
    ok: envOk,
    version: ARONA_VERSION,
    env: envStatuses,
    binaries,
    tools: toolCommands,
    stateDirWritable: stateDir.writable,
    ...(stateDir.reason ? { stateDirReason: stateDir.reason } : {}),
    privilege,
  };

  if (checkTools) {
    const results: Array<{ name: string; present: boolean; version?: string }> = [];
    for (const cmd of P0_TOOL_COMMANDS) {
      if (!commandExists(cmd.name, lookupPath)) {
        results.push({ name: cmd.name, present: false });
        continue;
      }
      try {
        const r = spawnSync(cmd.name, cmd.args, {
          timeout: 4000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          // Minimal env: never forward secrets to tool probes.
          env: { PATH: lookupPath, LANG: "C.UTF-8" },
        });
        const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
        const version = text.length > 0 ? sanitizeVersionLine(text) : r.status === 0 ? "present" : "no-version-output";
        results.push({ name: cmd.name, present: true, version: redactor.redactString(version) });
      } catch {
        results.push({ name: cmd.name, present: true, version: "unavailable" });
      }
    }
    report["toolVersions"] = results;
  }

  if (checkBenchmark) {
    const bench: Record<string, unknown> = { ok: false };
    let cfg: AronaConfig | undefined;
    try {
      cfg = loadConfig(env, redactor);
    } catch (e) {
      bench["error"] = e instanceof ConfigError ? `CONFIG_${e.variable}_${e.reasonCode}` : "CONFIG_ERROR";
    }
    if (cfg) {
      try {
        const client = new BenchmarkClient({
          baseUrl: cfg.benchmark.baseUrl,
          token: cfg.benchmark.token,
          apiPrefix: cfg.benchmark.apiPrefix,
          requestTimeoutMs: cfg.benchmark.requestTimeoutMs,
        });
        const probe = await client.probePrefix();
        bench["prefix"] = probe.prefix ?? cfg.benchmark.apiPrefix;
        bench["probeOk"] = probe.ok;
        bench["probeAttempts"] = probe.results.map((r) => ({ ok: r.ok, status: r.status ?? null, reason: r.reason ?? null }));
        if (probe.ok) {
          const list = await client.listChallenges();
          bench["ok"] = true;
          bench["challengeCount"] = list.challenges.length;
          bench["rawShape"] = list.rawShape;
          const first = list.challenges[0];
          if (first) {
            const keys = Object.keys(first.rawPublic).sort();
            bench["sampleFields"] = Array.from(
              new Set([
                ...keys,
                "uniqueCode",
                "name",
                "descriptionText",
                "isCompleted",
                "flagsTotal",
                "flagsCorrect",
                "containerStatus",
                "addresses",
              ]),
            );
          }
        }
      } catch (e) {
        const name = e instanceof Error ? e.name : "Error";
        bench["error"] = redactor.redactString(name);
      }
    }
    report["benchmark"] = bench;
  }

  if (jsonMode) {
    io.stdout(JSON.stringify(redactor.redactValue(report), null, 2) + "\n");
  } else {
    // NOTE: env rows are rendered as "<VAR>  <STATUS>" (no ":" or "=") so the redactor's
    // accidental-secret patterns (e.g. BENCHMARK_TOKEN: <value>) never mask the status word.
    const lines: string[] = [`arona doctor (v${ARONA_VERSION})`, "Environment:"];
    for (const s of envStatuses) {
      const code = s.status === "INVALID" && s.reasonCode ? s.reasonCode : undefined;
      lines.push(`  ${s.variable}  ${s.status}${code ? ` (${code})` : ""}`);
    }
    lines.push("Binaries:");
    for (const b of binaries) {
      lines.push(`  ${b.name}: ${b.present ? `PRESENT${b.version ? ` (${b.version})` : ""}` : "MISSING"}`);
    }
    lines.push(`arona-exec path: ${aronaExec.exists ? `PRESENT (${aronaExec.source})` : "MISSING"}`);
    lines.push("Tool commands:");
    const present = toolCommands.filter((t) => t.present).map((t) => t.name);
    const missing = toolCommands.filter((t) => !t.present).map((t) => t.name);
    lines.push(`  present: ${present.join(", ") || "(none)"}`);
    lines.push(`  missing: ${missing.join(", ") || "(none)"}`);
    lines.push(`State dir writable: ${stateDir.writable ? "YES" : `NO${stateDir.reason ? ` (${stateDir.reason})` : ""}`}`);
    lines.push(
      `Privilege: euid=${privilege.euid === null ? "unknown" : privilege.euid} root=${privilege.root} allowNonRootDev=${privilege.allowNonRootDev} ok=${privilege.ok}`,
    );
    if (checkTools) {
      lines.push("P0 tool versions:");
      for (const t of (report["toolVersions"] as Array<{ name: string; present: boolean; version?: string }>) ?? []) {
        lines.push(`  ${t.name}: ${t.present ? (t.version ?? "present") : "MISSING"}`);
      }
    }
    if (checkBenchmark) {
      const b = report["benchmark"] as Record<string, unknown>;
      lines.push("Benchmark probe:");
      lines.push(`  ok=${String(b["ok"])}${b["prefix"] ? ` prefix=${String(b["prefix"])}` : ""}${b["challengeCount"] !== undefined ? ` challenges=${String(b["challengeCount"])}` : ""}${b["error"] ? ` error=${String(b["error"])}` : ""}`);
      if (Array.isArray(b["sampleFields"])) lines.push(`  fields: ${(b["sampleFields"] as string[]).join(", ")}`);
    }
    lines.push(`Result: ${envOk ? "OK" : "FAILED (fix the environment items marked MISSING/INVALID)"}`);
    io.stdout(redactor.redactString(lines.join("\n") + "\n"));
  }
  return envOk ? 0 : 1;
}

export function version(io: CliIo = DEFAULT_IO): number {
  const piVersion = getPiVersion();
  io.stdout(`arona ${ARONA_VERSION}\npi ${piVersion}\nnode ${process.version}\n`);
  return 0;
}

interface AgentModule {
  createCommanderRunner?: (deps: { services: AronaServices; config: AronaConfig; logger: Logger; toolFactory?: unknown }) => CommanderRunner;
}

async function loadAgentModule(): Promise<AgentModule | undefined> {
  // Dynamic specifier (not a literal) so this module typechecks regardless of whether the
  // agent layer has been built yet. At runtime, dist/agent/index.js (or tsx src/agent/index.ts).
  const spec = "./agent/index.js";
  try {
    const mod = (await import(spec)) as AgentModule;
    return mod;
  } catch {
    return undefined;
  }
}

async function loadReportBuilder(): Promise<((db: AronaDb, runId: string, extra?: JsonObject) => JsonObject) | undefined> {
  const spec = "./controller/report.js";
  try {
    const mod = (await import(spec)) as { buildRunReport?: (db: AronaDb, runId: string, extra?: JsonObject) => JsonObject };
    return mod.buildRunReport;
  } catch {
    return undefined;
  }
}

function fallbackReport(db: AronaDb, runId: string, runResult: Record<string, unknown>): JsonObject {
  let challenges: unknown[] = [];
  try {
    challenges = db.listChallenges(runId).map((c) => ({
      unique_code: c.unique_code,
      status: c.status,
      flags_total: c.flags_total,
      flags_correct: c.flags_correct,
      error: c.error,
    }));
  } catch {
    challenges = [];
  }
  return {
    runId,
    status: typeof runResult["status"] === "string" ? (runResult["status"] as string) : "unknown",
    tasks: (runResult["tasks"] as JsonValue) ?? [],
    challenges: challenges as JsonValue,
  };
}

function ensureStateDirs(config: AronaConfig): void {
  const dirs = [
    config.runtime.stateDir,
    config.runtime.workspaceDir,
    join(config.runtime.stateDir, "logs"),
    join(config.runtime.stateDir, "sessions"),
    join(config.runtime.stateDir, "runs"),
  ];
  for (const d of dirs) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    try {
      chmodSync(d, 0o700);
    } catch {
      /* best effort */
    }
  }
  // The state root must be traversable by tool UIDs so workspace dirs under it are reachable.
  // Everything sensitive inside (state.sqlite, sessions/, logs/, runs/) stays 0700 root-only.
  try {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      chmodSync(config.runtime.stateDir, 0o711);
      if (config.runtime.workspaceDir.startsWith(config.runtime.stateDir + "/")) {
        chmodSync(config.runtime.stateDir, 0o711);
      }
    }
  } catch {
    /* best effort */
  }
}

export async function run(env: Env, io: CliIo = DEFAULT_IO): Promise<number> {
  const redactor = defaultRedactor;
  let config: AronaConfig;
  try {
    config = loadConfig(env, redactor);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.stderr(`config error: ${e.variable} ${e.reasonCode}${e.detail ? ` (${e.detail})` : ""}\n`);
    } else {
      io.stderr("config error: invalid configuration\n");
    }
    return 1;
  }
  const logger = new Logger({ level: config.runtime.logLevel, redactor });
  const runId = randomId("run-");
  let db: AronaDb | undefined;
  let scheduler: Scheduler | undefined;

  try {
    ensureStateDirs(config);
    db = AronaDb.open(join(config.runtime.stateDir, "state.sqlite"));
    const services: AronaServices = {
      config,
      db,
      logger: logger.child({ runId }),
      redactor,
      benchmark: undefined as unknown as BenchmarkClient,
      runId,
    };
    const benchmark = new BenchmarkClient({
      baseUrl: config.benchmark.baseUrl,
      token: config.benchmark.token,
      apiPrefix: config.benchmark.apiPrefix,
      requestTimeoutMs: config.benchmark.requestTimeoutMs,
    });
    services.benchmark = benchmark;

    const agentMod = await loadAgentModule();
    if (!agentMod || typeof agentMod.createCommanderRunner !== "function") {
      io.stderr("arona: agent layer not available (src/agent/index.ts createCommanderRunner not found); cannot run challenges\n");
      return 1;
    }
    let commander: CommanderRunner;
    try {
      commander = agentMod.createCommanderRunner({ services, config, logger: logger.child({ runId }) });
    } catch (e) {
      const msg = redactor.redactString(e instanceof Error ? e.message : String(e));
      io.stderr(`arona: failed to initialize commander runner: ${msg}\n`);
      return 1;
    }

    scheduler = new Scheduler({ config, db, logger: logger.child({ runId }), benchmark, commander, runId });
    const controller = new AbortController();
    let userAborted = false;
    const onSignal = (sig: NodeJS.Signals): void => {
      userAborted = true;
      logger.warn("signal received; aborting run", { signal: sig });
      scheduler?.abort();
      controller.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let result;
    try {
      result = await scheduler.run(controller.signal);
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }

    // Report: prefer worker-C's buildRunReport; fall back to an inline summary.
    let report: JsonObject;
    const extra: JsonObject = {
      status: result.status,
      tasks: result.tasks as unknown as JsonValue,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      ...(result.error ? { error: result.error } : {}),
      userAborted,
      capacityBackoffCount: result.capacityBackoffCount,
    };
    const buildReport = await loadReportBuilder();
    try {
      report = buildReport ? buildReport(db, runId, extra) : fallbackReport(db, runId, extra);
    } catch (e) {
      logger.warn("report builder failed; using fallback report", { error: e instanceof Error ? e.message : String(e) });
      report = fallbackReport(db, runId, extra);
    }

    try {
      const reportDir = join(config.runtime.stateDir, "runs", runId);
      mkdirSync(reportDir, { recursive: true, mode: 0o700 });
      const reportPath = join(reportDir, "report.json");
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      logger.warn("failed to write report file", { error: e instanceof Error ? e.message : String(e) });
    }

    try {
      await commander.dispose?.();
    } catch (e) {
      logger.warn("commander dispose failed", { error: e instanceof Error ? e.message : String(e) });
    }

    const summary: JsonObject = {
      runId,
      status: result.status,
      userAborted,
      tasks: result.tasks.map((t) => ({
        uniqueCode: t.uniqueCode,
        status: t.status,
        flagsAccepted: t.flagsAccepted,
        flagsSubmitted: t.flagsSubmitted,
        summary: redactor.redactString(t.summary ?? ""),
        ...(t.error ? { error: redactor.redactString(t.error) } : {}),
      })) as unknown as JsonValue,
      ...(result.error ? { error: redactor.redactString(result.error) } : {}),
      capacityBackoffCount: result.capacityBackoffCount,
    };
    io.stdout(JSON.stringify(redactor.redactValue(summary), null, 2) + "\n");

    // Exit code: 0 when the run completed or the user aborted after at least one task finished;
    // 1 for auth/prefix failures, plain errors, timeouts and abort-before-any-task.
    const tasksDone = result.tasks.filter((t) => t.status === "completed" || t.status === "skipped").length;
    if (result.status === "completed") return 0;
    if (result.status === "aborted") return userAborted && tasksDone > 0 ? 0 : 1;
    return 1;
  } catch (e) {
    const msg = redactor.redactString(e instanceof Error ? e.message : String(e));
    io.stderr(`arona: run failed: ${msg}\n`);
    return 1;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

interface MockE2EModule {
  runMockE2E?: (opts?: unknown) => Promise<unknown> | unknown;
}

function mockE2EExitCode(result: unknown): number {
  if (typeof result === "number") return result;
  if (typeof result === "object" && result !== null) {
    const obj = result as { exitCode?: unknown; code?: unknown; ok?: unknown };
    if (typeof obj.exitCode === "number") return obj.exitCode;
    if (typeof obj.code === "number") return obj.code;
    if (obj.ok === false) return 1;
  }
  return 0;
}

export async function mockE2E(env: Env, io: CliIo = DEFAULT_IO): Promise<number> {
  // Worker B owns the agent layer; it exposes `runMockE2E(opts?: MockE2EOptions)` from agent/index.ts.
  // Options are intentionally empty by default: mock-e2e creates its own temp state dir and uses
  // ARONA_MOCK_EXEC / ARONA_EXEC_BIN from the process environment when provided.
  const specs = ["./agent/index.js", "./agent/mock-e2e.js"];
  for (const spec of specs) {
    let mod: MockE2EModule | undefined;
    try {
      mod = (await import(spec)) as MockE2EModule;
    } catch {
      continue;
    }
    if (typeof mod.runMockE2E !== "function") continue;
    try {
      const result = await mod.runMockE2E({});
      const code = mockE2EExitCode(result);
      const safe = JSON.stringify(sanitizeMockResult(result));
      if (safe) io.stdout(safe.slice(0, 16 * 1024) + "\n");
      return code;
    } catch (e) {
      io.stderr(`arona: mock-e2e failed: ${redactorMessage(e)}\n`);
      return 1;
    }
  }
  io.stderr("arona: mock-e2e implementation not found (agent layer missing runMockE2E; run `npm run test:mock` for tests)\n");
  return 1;
}

/** Strip raw secret-shaped values from the mock-e2e result before echoing a bounded summary. */
function sanitizeMockResult(result: unknown): unknown {
  if (result === null || typeof result !== "object") return undefined;
  const obj = result as { ok?: unknown; report?: unknown };
  if (obj.report && typeof obj.report === "object") {
    return defaultRedactor.redactValue({ ok: obj.ok, report: obj.report });
  }
  return defaultRedactor.redactValue(result);
}

function redactorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.length > 500 ? `${msg.slice(0, 500)}…` : msg;
}

function printUsage(io: CliIo): void {
  io.stdout(
    [
      `arona ${ARONA_VERSION}`,
      "usage: arona <command> [options]",
      "commands:",
      "  run                 run the benchmark scheduler",
      "  solve <code> [--minutes N] [--rounds N] [--gap S] [--prestarted a,b]   solve one challenge, retrying until deadline",
      "  doctor [--json] [--tools] [--benchmark]   validate environment, binaries, tools, state dir",
      "  version             print version information",
      "  mock-e2e            run the local mock end-to-end scenario (if agent layer provides it)",
      "",
    ].join("\n"),
  );
}

export async function main(argv: string[] = process.argv.slice(2), env: Env = process.env, io: CliIo = DEFAULT_IO): Promise<number> {
  const command = argv[0];
  const rest = argv.slice(1);
  switch (command) {
    case "run":
      return run(env, io);
    case "solve":
      return solve(env, rest, io);
    case "doctor":
      return doctor(env, rest, io);
    case "version":
    case "--version":
    case "-v":
      return version(io);
    case "mock-e2e":
      return mockE2E(env, io);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printUsage(io);
      return command === undefined ? 1 : 0;
    default:
      io.stderr(`arona: unknown command '${command}'\n`);
      printUsage(io);
      return 2;
  }
}

function isDirectInvocation(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const self = fileURLToPath(import.meta.url);
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().then(
    (code) => {
      // Allow stdout to flush before exiting.
      process.exitCode = code;
    },
    () => {
      process.stderr.write("arona: fatal error\n");
      process.exitCode = 1;
    },
  );
}

export type { ChallengeContext, CommanderOutcome };
