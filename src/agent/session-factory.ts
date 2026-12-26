/**
 * Pi 1.11.0 session factory.
 *
 * Builds a Commander or Specialist AgentSession with:
 *  - explicit model/thinking level from config
 *  - DefaultResourceLoader (no extensions, no context files, optional Arona skills, explicit system prompt)
 *  - SettingsManager.inMemory (compaction & retry off for determinism)
 *  - SessionManager.create(cwd=workspace, sessionDir=root-only state dir) -> JSONL 0600
 *  - noTools: "all" + tools allowlist + customTools from the tool layer
 *  - hard assertion that active tools equal the expected allowlist (no builtin leakage)
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { AronaConfig } from "../config.js";
import type { AronaServices, ChallengeContext, ToolBuildDeps } from "../contracts.js";
import { SYSTEM_PROMPT_CORE } from "../prompts/system.js";
import { COMMANDER_PROMPT } from "../prompts/commander.js";
import { buildSpecialistSystemPrompt } from "../prompts/specialist.js";
import type { SpecialistRole } from "../types.js";

/**
 * Tool allowlists pinned by docs/CONTRACTS.md §2.3.
 * The tool layer's `COMMANDER_TOOL_NAMES` / `SPECIALIST_TOOL_NAMES` should match these; we
 * intersect with what the factory actually produced and assert exact equality.
 */
export const EXPECTED_COMMANDER_TOOLS: readonly string[] = [
  "arona_bash",
  "arona_read",
  "arona_write",
  "arona_edit",
  "arona_ls",
  "arona_grep",
  "arona_record_evidence",
  "arona_list_evidence",
  "arona_submit_flag",
  "arona_task_status",
  "arona_task_finish",
  "arona_delegate",
  "arona_delegate_wait",
] as const;

export const EXPECTED_SPECIALIST_TOOLS: readonly string[] = [
  "arona_bash",
  "arona_read",
  "arona_write",
  "arona_edit",
  "arona_ls",
  "arona_grep",
  "arona_record_evidence",
  "arona_list_evidence",
  "arona_task_status",
] as const;

/** Builtin Pi tools that must never be active in an Arona session. */
export const FORBIDDEN_BUILTIN_TOOLS: readonly string[] = ["bash", "read", "write", "edit", "ls", "grep", "find", "powershell"] as const;

/**
 * Tool factory type: the tool layer's `buildTools(deps: ToolBuildDeps): ToolDefinition[]`.
 * Injected by tests; production uses a lazy dynamic import of `../tools/index.js` so the
 * agent layer compiles before the tool layer exists.
 */
export type ToolFactory = (deps: ToolBuildDeps) => ToolDefinition[] | Promise<ToolDefinition[]>;

/**
 * Load the tool layer lazily. The specifier is kept in a variable so TypeScript does not require
 * `src/tools/index.ts` to exist at compile time (worker-A owns it; tests inject a fake factory).
 */
export async function defaultToolFactory(deps: ToolBuildDeps): Promise<ToolDefinition[]> {
  const specifier = "../tools/index.js";
  let mod: unknown;
  try {
    mod = await import(/* @vite-ignore */ specifier);
  } catch (e) {
    throw new Error(`Tool layer unavailable (${specifier}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const fn = (mod as { buildTools?: unknown }).buildTools;
  if (typeof fn !== "function") {
    throw new Error(`Tool layer module ${specifier} does not export buildTools()`);
  }
  const tools = (fn as ToolFactory)(deps);
  if (!Array.isArray(tools)) throw new Error("buildTools() did not return an array");
  return tools;
}

export interface ResolveToolFactoryOpts {
  /** Directory containing the `skills/` folder (repo root or /app). */
  skillsDir?: string;
  /** Override repo root for skills discovery (tests). */
  projectRoot?: string;
}

/**
 * Resolve the optional Arona skills directory (`skills/` in the repo). Returns undefined when
 * no directory with SKILL.md files is found so the agent still runs with the base prompt.
 */
export function resolveSkillsDir(opts: ResolveToolFactoryOpts = {}): string | undefined {
  const candidates: string[] = [];
  if (opts.skillsDir) candidates.push(opts.skillsDir);
  if (opts.projectRoot) candidates.push(join(opts.projectRoot, "skills"));
  if (process.env.ARONA_SKILLS_DIR) candidates.push(process.env.ARONA_SKILLS_DIR);
  // Repo-relative fallbacks from module/cwd locations (src/agent or dist/agent -> ../../skills).
  const here = dirname(new URL(import.meta.url).pathname);
  candidates.push(resolve(here, "../../skills"), resolve(here, "../../../skills"));
  candidates.push(resolve(process.cwd(), "skills"));
  for (const dir of candidates) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface SessionFactoryDeps {
  services: AronaServices;
  config: AronaConfig;
  runtime: import("@earendil-works/pi-coding-agent").ModelRuntime;
  model: Model<any>;
  toolFactory?: ToolFactory;
  skillsDir?: string;
}

export interface CreateSessionArgs {
  /** Session role; affects system prompt + allowed tools. */
  role: "commander" | "specialist";
  /** Specialist role (required when role === "specialist"). */
  specialistRole?: SpecialistRole;
  /** Challenge context (workspace, session dir, deadline, ids). */
  challenge: ChallengeContext;
  /** Per-session DB session id (sessions table row). */
  sessionId: string;
  /** Delegate manager (commander only). */
  delegate?: ToolBuildDeps["delegate"];
  /** Finish callback (commander only). */
  onFinish?: ToolBuildDeps["onFinish"];
  /** Status getter (commander only). */
  getStatus?: ToolBuildDeps["getStatus"];
  /** Optional tool event observer. */
  onToolEvent?: ToolBuildDeps["onToolEvent"];
  /** Pre-built executor/evidence/submission/storage (commander creates them once per challenge). */
  executor: ToolBuildDeps["executor"];
  evidence: ToolBuildDeps["evidence"];
  submission: ToolBuildDeps["submission"];
  storage: ToolBuildDeps["storage"];
  /** Ephemeral agent directory root; a fresh subdir is created per session. */
  agentDirRoot?: string;
}

export interface AronaSessionHandle {
  session: AgentSession;
  sessionId: string;
  role: "commander" | "specialist";
  specialistRole?: SpecialistRole;
  systemPrompt: string;
  activeTools: string[];
  sessionFile: string | undefined;
  agentDir: string;
  /** Unsubscribe all listeners and dispose the Pi session; removes the ephemeral agent dir. */
  dispose(): void;
}

export interface CreateAronaSessionResult {
  /** The live Pi AgentSession (convenience alias of `handle.session`). */
  session: AgentSession;
  handle: AronaSessionHandle;
  runtimeConfig: { activeTools: string[]; systemPrompt: string };
  dispose: () => void;
}

/**
 * Compact skills index appended to the system prompt. Descriptions route the model to a skill;
 * full content is loaded on demand via `arona_bash` (cat <location>) because Arona has no
 * builtin read tool and `arona_read` is workspace-scoped.
 */
function renderSkillsIndex(skills: Array<{ name: string; description: string; filePath: string }>): string {
  const lines: string[] = [];
  lines.push("## Available skills (generic methodology references)");
  lines.push(
    "These are optional, read-only methodology guides shipped with Arona (generic, not task-specific). When a task matches a description, load the skill once with `arona_bash` (e.g. `cat <location>`), then follow it. Do not load skills unrelated to the task; their absolute paths are read-only references, not writable targets.",
  );
  lines.push("<available_skills>");
  for (const sk of skills) {
    const desc = sk.description.replace(/\s+/g, " ").trim();
    lines.push(`  <skill>`);
    lines.push(`    <name>${sk.name}</name>`);
    lines.push(`    <description>${desc}</description>`);
    lines.push(`    <location>${sk.filePath}</location>`);
    lines.push(`  </skill>`);
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function buildBaseSystemPrompt(role: "commander" | "specialist", specialistRole?: SpecialistRole): string {
  const parts: string[] = [SYSTEM_PROMPT_CORE];
  if (role === "commander") parts.push(COMMANDER_PROMPT);
  else parts.push(buildSpecialistSystemPrompt(specialistRole ?? "recon"));
  return parts.join("\n\n");
}

/**
 * Create an ephemeral agent directory (0700) for a session. Never points at `~/.pi`.
 */
export function createEphemeralAgentDir(root?: string): string {
  const parent = root ?? tmpdir();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "arona-agent-"));
  chmodSync(dir, 0o700);
  return dir;
}

/** Ensure the session JSONL file is 0600 once written (SessionManager writes with default umask). */
export function secureSessionFile(path: string | undefined): boolean {
  if (!path) return false;
  try {
    if (!existsSync(path)) return false;
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** Create an Arona session per the caller's role. Asserts active tools == expected allowlist. */
export async function createAronaSession(deps: SessionFactoryDeps, args: CreateSessionArgs): Promise<CreateAronaSessionResult> {
  const { services, config, runtime, model } = deps;
  const role = args.role;
  const specialistRole = role === "specialist" ? (args.specialistRole ?? "recon") : undefined;
  const sessionId = args.sessionId;

  // 1. Session-scoped tool definitions via the tool layer (injected in tests; dynamic import in prod).
  const toolFactory = deps.toolFactory ?? defaultToolFactory;
  const buildDeps: ToolBuildDeps = {
    services,
    challenge: args.challenge,
    executor: args.executor,
    evidence: args.evidence,
    submission: args.submission,
    storage: args.storage,
    role,
    sessionId,
    ...(args.delegate && role === "commander" ? { delegate: args.delegate } : {}),
    ...(args.onFinish && role === "commander" ? { onFinish: args.onFinish } : {}),
    ...(args.getStatus ? { getStatus: args.getStatus } : {}),
    ...(args.onToolEvent ? { onToolEvent: args.onToolEvent } : {}),
  };
  const tools = await toolFactory(buildDeps);
  if (!Array.isArray(tools)) throw new Error("toolFactory did not return an array of ToolDefinition");

  const toolNames = tools.map((t) => t.name);
  const duplicate = toolNames.find((n, i) => toolNames.indexOf(n) !== i);
  if (duplicate) throw new Error(`Duplicate tool name from toolFactory: ${duplicate}`);
  const builtinLeak = toolNames.filter((n) => FORBIDDEN_BUILTIN_TOOLS.includes(n));
  if (builtinLeak.length > 0) throw new Error(`Tool factory exposed forbidden builtin tool names: ${builtinLeak.join(", ")}`);

  // Specialist safety invariant: never expose submit/delegate/finish to specialists, regardless of factory.
  if (role === "specialist") {
    const forbiddenForSpecialist = toolNames.filter(
      (n) => n === "arona_submit_flag" || n === "arona_delegate" || n === "arona_delegate_wait" || n === "arona_task_finish",
    );
    if (forbiddenForSpecialist.length > 0) {
      throw new Error(`Specialist session cannot expose commander-only tools: ${forbiddenForSpecialist.join(", ")}`);
    }
  }

  const expected: readonly string[] = role === "commander" ? EXPECTED_COMMANDER_TOOLS : EXPECTED_SPECIALIST_TOOLS;
  // Contract: active tools == the names the factory built, and for commander must include the pinned set.
  // We accept a superset for specialists ONLY if it's within the expected list (no extra tools).
  // The active tool list must be exactly the pinned allowlist for the role: reject unexpected
  // extras (prevents silent tool-surface expansion) and missing required tools.
  const unexpected = toolNames.filter((n) => !expected.includes(n));
  if (unexpected.length > 0) {
    throw new Error(`${role === "commander" ? "Commander" : "Specialist"} tool factory produced non-allowlisted tools: ${unexpected.join(", ")}`);
  }
  const missing = expected.filter((n) => !toolNames.includes(n));
  if (missing.length > 0) {
    throw new Error(`${role === "commander" ? "Commander" : "Specialist"} tool factory missing required tools: ${missing.join(", ")}`);
  }

  // 2. Ephemeral agent dir + 0700 session dir.
  const agentDir = createEphemeralAgentDir(args.agentDirRoot);
  mkdirSync(args.challenge.sessionDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(args.challenge.sessionDir, 0o700);
  } catch {
    /* best effort */
  }
  mkdirSync(args.challenge.workspace.root, { recursive: true, mode: 0o700 });

  const systemPrompt = buildBaseSystemPrompt(role, specialistRole);
  // Retry policy: deterministic tests keep retry off unless explicitly enabled via env
  // (ARONA_PI_RETRY_ENABLED=1), in which case transient model-layer errors are retried
  // with exponential backoff. An optional ARONA_PI_HTTP_TIMEOUT_MS sets the provider request timeout.
  const retryEnabled = process.env.ARONA_PI_RETRY_ENABLED === "1";
  const retryMax = Number.parseInt(process.env.ARONA_PI_RETRY_MAX ?? "3", 10);
  const retryBase = Number.parseInt(process.env.ARONA_PI_RETRY_BASE_MS ?? "2000", 10);
  const httpTimeout = Number.parseInt(process.env.ARONA_PI_HTTP_TIMEOUT_MS ?? "600000", 10);
  // Long-task compaction (P2 evaluation): off by default to keep local tests deterministic, but
  // configurable for long-running solves (e.g. 1M-context tasks with many tool turns) via
  // ARONA_PI_COMPACTION_ENABLED=1 with optional reserve/keepRecent token settings. Pi's compaction
  // summarizes old turns and preserves a recent tail; the supervisor handoff (artifacts/plan.md)
  // remains the primary cross-round state, so compaction is an optional in-run safety valve.
  const compactionEnabled = process.env.ARONA_PI_COMPACTION_ENABLED === "1";
  const compactionReserve = Number.parseInt(process.env.ARONA_PI_COMPACTION_RESERVE_TOKENS ?? "16384", 10);
  const compactionKeepRecent = Number.parseInt(process.env.ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS ?? "20000", 10);
  const settings = SettingsManager.inMemory({
    compaction: {
      enabled: compactionEnabled,
      reserveTokens: Number.isFinite(compactionReserve) ? Math.max(0, compactionReserve) : 16384,
      keepRecentTokens: Number.isFinite(compactionKeepRecent) ? Math.max(0, compactionKeepRecent) : 20000,
    },
    retry: {
      enabled: retryEnabled,
      maxRetries: Number.isFinite(retryMax) ? Math.max(0, retryMax) : 3,
      baseDelayMs: Number.isFinite(retryBase) ? Math.max(100, retryBase) : 2000,
      provider: { timeoutMs: Number.isFinite(httpTimeout) ? Math.max(10_000, httpTimeout) : 600_000, maxRetryDelayMs: 60_000 },
    },
  });

  // Optional repo skills (generic domain methodology); fall back cleanly if absent.
  const skillsDir = deps.skillsDir && existsSync(deps.skillsDir) ? deps.skillsDir : resolveSkillsDir({ skillsDir: deps.skillsDir });
  // Pi's buildSystemPrompt only renders <available_skills> when builtin read/bash tools are active;
  // Arona disables builtins and uses arona_read/arona_bash instead, so we render the index ourselves
  // into appendSystemPrompt (loaded from the same DefaultResourceLoader->reload() skill scan).
  let skillsAppend: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd: args.challenge.workspace.root,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noContextFiles: true,
    noSkills: !skillsDir,
    ...(skillsDir ? { additionalSkillPaths: [skillsDir] } : {}),
    systemPrompt,
    appendSystemPrompt: [],
  });
  await loader.reload();
  if (skillsDir) {
    try {
      const loaded = loader.getSkills().skills as Array<{ name: string; description: string; filePath: string; disableModelInvocation?: boolean }>;
      const visible = loaded.filter((sk) => !sk.disableModelInvocation);
      if (visible.length > 0) skillsAppend = [renderSkillsIndex(visible)];
    } catch {
      /* skills are optional */
    }
  }
  // Rebuild the loader with the skills index appended (appendSystemPrompt is plain text).
  const loaderWithSkills = new DefaultResourceLoader({
    cwd: args.challenge.workspace.root,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noContextFiles: true,
    noSkills: !skillsDir,
    ...(skillsDir ? { additionalSkillPaths: [skillsDir] } : {}),
    systemPrompt,
    appendSystemPrompt: skillsAppend,
  });
  await loaderWithSkills.reload();

  // SessionManager may create/open the JSONL file at construction; tighten permissions (0600)
  // immediately so a live session is never world-readable under a permissive umask.
  const prevUmask = process.umask(0o077);
  let sessionManager: SessionManager;
  let initialSessionFile: string | undefined;
  try {
    sessionManager = SessionManager.create(args.challenge.workspace.root, args.challenge.sessionDir);
    initialSessionFile = sessionManager.getSessionFile();
    if (initialSessionFile) {
      // SessionManager may defer file creation; write the header eagerly via SessionManager API? Attempt chmod if present.
      secureSessionFile(initialSessionFile);
    }
  } finally {
    process.umask(prevUmask);
  }

  // 3. Create the Pi session with strict tool allowlist.
  const thinkingLevel = config.model.reasoningEffort;
  const created = await createAgentSession({
    cwd: args.challenge.workspace.root,
    agentDir,
    model,
    thinkingLevel,
    modelRuntime: runtime,
    resourceLoader: loaderWithSkills,
    sessionManager,
    settingsManager: settings,
    noTools: "all",
    tools: [...toolNames],
    customTools: tools,
  });
  const session = created.session;
  // Tighten the session JSONL immediately after creation (header may have been written now).
  try {
    if (initialSessionFile && existsSync(initialSessionFile)) chmodSync(initialSessionFile, 0o600);
  } catch {
    /* best effort; commander/delegates also chmod after prompt */
  }

  // 4. Post-creation invariants.
  const activeTools = [...session.getActiveToolNames()].sort();
  const expectedSorted = [...toolNames].sort();
  const actualSet = new Set(activeTools);
  const expectedSet = new Set(expectedSorted);
  const missingActive = expectedSorted.filter((n) => !actualSet.has(n));
  const extraActive = activeTools.filter((n) => !expectedSet.has(n));
  if (missingActive.length > 0 || extraActive.length > 0) {
    try {
      session.dispose();
    } catch {
      /* ignore */
    }
    rmSync(agentDir, { recursive: true, force: true });
    throw new Error(
      `Active tool allowlist mismatch (role=${role}): missing=[${missingActive.join(",")}] extra=[${extraActive.join(",")}]`,
    );
  }
  // Explicit builtin leakage check (defense in depth against noTools misconfiguration).
  const leakedBuiltins = activeTools.filter((n) => FORBIDDEN_BUILTIN_TOOLS.includes(n));
  if (leakedBuiltins.length > 0) {
    try {
      session.dispose();
    } catch {
      /* ignore */
    }
    rmSync(agentDir, { recursive: true, force: true });
    throw new Error(`Builtin tools leaked into active set: ${leakedBuiltins.join(", ")}`);
  }

  if (session.model?.api !== "openai-completions") {
    try {
      session.dispose();
    } catch {
      /* ignore */
    }
    rmSync(agentDir, { recursive: true, force: true });
    throw new Error(`Unexpected session model api: ${String(session.model?.api)}`);
  }
  if (session.thinkingLevel !== thinkingLevel) {
    try {
      session.dispose();
    } catch {
      /* ignore */
    }
    rmSync(agentDir, { recursive: true, force: true });
    throw new Error(`Thinking level mismatch: expected ${thinkingLevel}, got ${session.thinkingLevel}`);
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      session.dispose();
    } catch {
      /* ignore */
    }
    try {
      rmSync(agentDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  const handle: AronaSessionHandle = {
    session,
    sessionId,
    role,
    ...(specialistRole ? { specialistRole } : {}),
    systemPrompt: session.systemPrompt,
    activeTools,
    sessionFile: initialSessionFile,
    agentDir,
    dispose,
  };

  return {
    session,
    handle,
    runtimeConfig: { activeTools, systemPrompt: session.systemPrompt },
    dispose,
  };
}

export interface CreateRoleSessionOpts extends Omit<CreateSessionArgs, "role"> {
  role: "commander" | "specialist";
}

/** Convenience wrapper: create a commander session. */
export async function createCommanderSession(
  deps: SessionFactoryDeps,
  args: Omit<CreateSessionArgs, "role" | "specialistRole">,
): Promise<CreateAronaSessionResult> {
  return createAronaSession(deps, { ...args, role: "commander" });
}

/** Convenience wrapper: create a specialist session for a specific role. */
export async function createSpecialistSession(
  deps: SessionFactoryDeps,
  args: Omit<CreateSessionArgs, "role"> & { specialistRole: SpecialistRole },
): Promise<CreateAronaSessionResult> {
  return createAronaSession(deps, { ...args, role: "specialist" });
}

/** Listen to events and track usage/turns; returns an unsubscribe function and live counters. */
export interface SessionUsageTracker {
  turns: number;
  tokensIn: number;
  tokensOut: number;
  assistantMessages: number;
  toolCalls: number;
  abortReason?: string;
  unsubscribe(): void;
}

export function trackSessionUsage(session: AgentSession, onEvent?: (ev: AgentSessionEvent) => void): SessionUsageTracker {
  const tracker: SessionUsageTracker = {
    turns: 0,
    tokensIn: 0,
    tokensOut: 0,
    assistantMessages: 0,
    toolCalls: 0,
    unsubscribe: () => {},
  };
  const unsub = session.subscribe((ev: AgentSessionEvent) => {
    try {
      if (ev.type === "turn_end") tracker.turns += 1;
      else if (ev.type === "message_end") {
        const msg = ev.message as { role?: string; usage?: { input?: number; output?: number } };
        if (msg.role === "assistant") {
          tracker.assistantMessages += 1;
          tracker.tokensIn += Math.max(0, msg.usage?.input ?? 0);
          tracker.tokensOut += Math.max(0, msg.usage?.output ?? 0);
        }
      } else if (ev.type === "tool_execution_start") {
        tracker.toolCalls += 1;
      }
    } catch {
      /* listener must never break the agent loop */
    }
    try {
      onEvent?.(ev);
    } catch {
      /* ignore observer errors */
    }
  });
  tracker.unsubscribe = () => {
    try {
      unsub();
    } catch {
      /* ignore */
    }
  };
  return tracker;
}
