/**
 * Bounded specialist delegation for one challenge.
 *
 * - `enqueue()` persists a `jobs` row (depth=1, status=queued) and returns the job id immediately.
 * - A per-challenge semaphore limits concurrently running specialists to `specialistConcurrency`
 *   and bounds the pending queue (limit + 2). limit === 0 disables delegation entirely.
 * - Each job gets a fresh specialist Pi session (independent context, specialist tool subset —
 *   never submit/delegate/task_finish) scoped to the shared workspace/evidence store.
 * - Results are reduced to `{summary (<= 8 KiB), evidenceIds}` in `jobs.result_json`; the commander
 *   `wait()`s for it and never receives the specialist transcript.
 */
import { join } from "node:path";
import { randomId, nowIso, type JobRow } from "../state/db.js";
import type { AronaConfig } from "../config.js";
import type { AronaServices, ChallengeContext, DelegateManager, DelegateWaitResult, EvidenceService, ExecRunner, StorageManager, SubmissionGate, ToolBuildDeps, WorkspaceLayout } from "../contracts.js";
import type { SpecialistRole, JsonObject } from "../types.js";
import type { ModelRuntime, AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import {
  createAronaSession,
  EXPECTED_SPECIALIST_TOOLS,
  secureSessionFile,
  trackSessionUsage,
  type AronaSessionHandle,
  type ToolFactory,
} from "./session-factory.js";
import { buildSpecialistPrompt, SPECIALIST_ROLES } from "../prompts/specialist.js";
import { truncateText } from "../prompts/system.js";

export const MAX_DELEGATE_SUMMARY_BYTES = 8 * 1024;
// Defaults raised after the v1 eval review: deep binary/web specialist jobs were hitting the
// old 5m / 40 turns / 500k tokens caps before finishing. Configurable via ARONA_DELEGATE_*
// (config.runtime.delegate); safety boundaries (depth 1, queue cap, parent deadline, no
// submit) are unchanged.
export const DEFAULT_JOB_DEADLINE_CAP_MS = 480_000; // 8 minutes per specialist unless parent budget is shorter
export const DEFAULT_JOB_MAX_TURNS = 60;
export const DEFAULT_JOB_MAX_TOKENS = 1_000_000;
const MAX_JOB_TASK_BYTES = 8 * 1024;
const MAX_CONTEXT_HINT_BYTES = 4 * 1024;
const MAX_ERROR_BYTES = 500;
/** Cap for the shared pending queue: running + queued <= concurrency + QUEUE_HEADROOM. */
export const QUEUE_HEADROOM = 2;

export class DelegateError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DelegateError";
    this.code = code;
  }
}

/** Raised when a delegate request exceeds concurrency/queue limits or delegation is disabled. */
export class DelegateLimitError extends DelegateError {
  constructor(message: string, code = "DELEGATE_LIMIT") {
    super(code, message);
    this.name = "DelegateLimitError";
  }
}

/** Raised when delegation is attempted from a non-commander depth (depth >= 1). */
export class DelegateDepthError extends DelegateError {
  constructor(message = "delegation depth limit reached (max depth 1); specialists cannot delegate") {
    super("DELEGATE_DEPTH", message);
    this.name = "DelegateDepthError";
  }
}

/** Raised when there is no remaining task budget to start a delegate. */
export class DelegateBudgetError extends DelegateError {
  constructor(message = "no time budget remaining for delegation") {
    super("DELEGATE_BUDGET", message);
    this.name = "DelegateBudgetError";
  }
}

export interface DelegateManagerDeps {
  services: AronaServices;
  config: AronaConfig;
  runtime: ModelRuntime;
  model: Model<any>;
  /** Challenge context. When omitted, a minimal context is derived from workspace/sessionDir/budget. */
  challenge?: ChallengeContext;
  workspace: WorkspaceLayout;
  sessionDir: string;
  parentSessionId: string;
  specialistConcurrency: number;
  /** Parent task budget; specialists never outlive it. */
  budget: { deadlineMs: number; maxTurns?: number; maxTokens?: number };
  toolFactory?: ToolFactory;
  /** Subsystem services; when omitted they are resolved lazily from the tool/controller layers. */
  executor?: ExecRunner;
  evidence?: EvidenceService;
  submission?: SubmissionGate;
  storage?: StorageManager;
  /** Optional cap on per-job wall clock (default 300s); also bounded by the parent deadline. */
  perJobDeadlineCapMs?: number;
  /** Optional per-job hard token/turn caps. */
  perJobMaxTurns?: number;
  perJobMaxTokens?: number;
  /** Current depth of the session creating this manager (commander = 0). */
  depth?: number;
  /** Parent session id recorded on jobs (defaults to parentSessionId). */
  parentSession?: string;
  /** Maximum delegation depth allowed (default 1; depth >= maxDepth is rejected). */
  maxDepth?: number;
  /** Poll interval for wait() (ms). */
  pollMs?: number;
  /** Optional skills directory for specialist sessions. */
  skillsDir?: string;
  /** Optional ephemeral agent dir root (tests). */
  agentDirRoot?: string;
}

interface InternalJob {
  jobId: string;
  role: SpecialistRole;
  task: string;
  contextHint?: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  resultJson: JsonObject | null;
  error?: string;
  controller?: AbortController;
  promise?: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function terminalStatus(s: string): boolean {
  return s === "done" || s === "failed" || s === "cancelled";
}

function extractEvidenceIdsFromResult(result: unknown, into: Set<string>): void {
  if (!result || typeof result !== "object") return;
  const r = result as Record<string, unknown>;
  const pushList = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const id of v) if (typeof id === "string" && id.length > 0) into.add(id);
    }
  };
  pushList(r["evidence_ids"]);
  pushList(r["evidenceIds"]);
  const details = r["details"];
  if (details && typeof details === "object") {
    const d = details as Record<string, unknown>;
    pushList(d["evidence_ids"]);
    pushList(d["evidenceIds"]);
    const data = d["data"];
    if (data && typeof data === "object") {
      const dd = data as Record<string, unknown>;
      pushList(dd["evidence_ids"]);
      pushList(dd["evidenceIds"]);
    }
  }
  const sc = r["structuredContent"];
  if (sc && typeof sc === "object") {
    const s = sc as Record<string, unknown>;
    pushList(s["evidence_ids"]);
    pushList(s["evidenceIds"]);
  }
}

/**
 * Per-challenge delegate manager (implements the pinned `DelegateManager` contract).
 * Also exposes stats/abortAll for the commander lifecycle.
 */
export class DelegateManagerImpl implements DelegateManager {
  readonly #deps: DelegateManagerDeps;
  readonly #challengeId: string;
  readonly #depth: number;
  readonly #maxDepth: number;
  readonly #limit: number;
  readonly #maxInFlight: number;
  readonly #pollMs: number;
  readonly #perJobDeadlineCapMs: number;
  readonly #perJobMaxTurns: number;
  readonly #perJobMaxTokens: number;
  readonly #jobs = new Map<string, InternalJob>();
  readonly #queue: string[] = [];
  #running = 0;
  #closed = false;
  #abortPromise: Promise<void> | undefined;
  #subsystems: { executor: ExecRunner; evidence: EvidenceService; submission: SubmissionGate; storage: StorageManager } | undefined;

  constructor(deps: DelegateManagerDeps) {
    // Allow the documented minimal wiring (without an explicit challenge) by deriving a minimal
    // ChallengeContext from workspace/sessionDir/budget. The commander always passes the full ctx.
    const challenge: ChallengeContext = deps.challenge ?? {
      runId: deps.services.runId,
      challengeId: deps.workspace.root.split("/").filter(Boolean).pop() ?? "challenge",
      challenge: {
        uniqueCode: deps.workspace.root.split("/").filter(Boolean).pop() ?? "challenge",
        rawPublic: {},
        isCompleted: false,
        flagsTotal: null,
        flagsCorrect: null,
        containerStatus: null,
        addresses: [],
      },
      workspace: deps.workspace,
      sessionDir: deps.sessionDir,
      deadlineMs: deps.budget.deadlineMs,
      toolUid: deps.services.config.isolation.toolUid,
      toolGid: deps.services.config.isolation.toolGid,
    };
    this.#deps = { ...deps, challenge };
    this.#challengeId = challenge.challengeId;
    this.#depth = deps.depth ?? 0;
    this.#maxDepth = deps.maxDepth ?? 1;
    this.#limit = Math.max(0, Math.floor(deps.specialistConcurrency));
    this.#maxInFlight = this.#limit + QUEUE_HEADROOM;
    this.#pollMs = deps.pollMs ?? 25;
    this.#perJobDeadlineCapMs = deps.perJobDeadlineCapMs ?? DEFAULT_JOB_DEADLINE_CAP_MS;
    this.#perJobMaxTurns = deps.perJobMaxTurns ?? DEFAULT_JOB_MAX_TURNS;
    this.#perJobMaxTokens = deps.perJobMaxTokens ?? DEFAULT_JOB_MAX_TOKENS;
  }

  get activeCount(): number {
    return this.#running;
  }

  get queuedCount(): number {
    return this.#queue.length;
  }

  get concurrencyLimit(): number {
    return this.#limit;
  }

  isClosed(): boolean {
    return this.#closed;
  }

  /** Enforce role/depth/concurrency/budget, persist the job row, and schedule processing. */
  async enqueue(input: { role: SpecialistRole; task: string; contextHint?: string }): Promise<{ jobId: string; status: string }> {
    // Materialize any un-pumped queue entries before enforcing limits: a queued job that has not
    // started yet must still count against the in-flight cap and be cancellable by abortAll().
    this.#materializeQueued();
    if (this.#depth >= this.#maxDepth) throw new DelegateDepthError();
    if (this.#closed) throw new DelegateLimitError("delegate manager is closed", "DELEGATE_DISABLED");
    if (this.#limit === 0) throw new DelegateLimitError("delegation disabled (ARONA_SPECIALIST_CONCURRENCY=0)", "DELEGATE_DISABLED");
    const role = input.role;
    if (!SPECIALIST_ROLES.includes(role)) {
      throw new DelegateError("DELEGATE_INVALID_ROLE", `unknown specialist role: ${String(role)}`);
    }
    if (typeof input.task !== "string" || input.task.trim().length === 0) {
      throw new DelegateError("DELEGATE_INVALID_TASK", "delegate task must be a non-empty string");
    }
    if (Date.now() >= this.#deps.budget.deadlineMs) {
      throw new DelegateBudgetError("task deadline reached; cannot start new delegate");
    }
    if (this.#running + this.#queue.length >= this.#maxInFlight) {
      throw new DelegateLimitError(
        `delegate limit reached: running=${this.#running} queued=${this.#queue.length} limit=${this.#limit} maxInFlight=${this.#maxInFlight}`,
      );
    }
    const task = truncateText(input.task.trim(), MAX_JOB_TASK_BYTES);
    const contextHint = input.contextHint && input.contextHint.trim() ? truncateText(input.contextHint.trim(), MAX_CONTEXT_HINT_BYTES) : undefined;
    const jobId = randomId("job_");
    const ts = nowIso();
    const row: JobRow = {
      id: jobId,
      challenge_id: this.#challengeId,
      parent_session: this.#deps.parentSessionId,
      role,
      depth: 1,
      task_text: task,
      status: "queued",
      result_json: null,
      error: null,
      created_at: ts,
      started_at: null,
      finished_at: null,
    };
    this.#deps.services.db.createJob(row);
    const entry: InternalJob = {
      jobId,
      role,
      task,
      ...(contextHint ? { contextHint } : {}),
      status: "queued",
      resultJson: null,
    };
    this.#jobs.set(jobId, entry);
    this.#queue.push(jobId);
    this.#deps.services.logger.debug("delegate enqueued", { jobId, role, challenge: this.#challengeId });
    // Start processing asynchronously without awaiting.
    setImmediate(() => this.#pump());
    return { jobId, status: "queued" };
  }

  /** Ensure every job still marked queued in the DB has an in-memory entry. */
  #materializeQueued(): void {
    try {
      const rows = this.#deps.services.db.listJobs(this.#challengeId);
      for (const row of rows) {
        if (row.status !== "queued" || this.#jobs.has(row.id)) continue;
        let role: SpecialistRole = "recon";
        if (SPECIALIST_ROLES.includes(row.role as SpecialistRole)) role = row.role as SpecialistRole;
        const entry: InternalJob = { jobId: row.id, role, task: row.task_text, status: "queued", resultJson: null };
        this.#jobs.set(row.id, entry);
        this.#queue.push(row.id);
      }
    } catch {
      /* best effort */
    }
  }

  #pump(): void {
    if (this.#closed) return;
    this.#materializeQueued();
    while (this.#running < this.#limit && this.#queue.length > 0) {
      const jobId = this.#queue.shift()!;
      const entry = this.#jobs.get(jobId);
      if (!entry || entry.status !== "queued") continue;
      this.#running += 1;
      this.#deps.services.logger.debug("delegate starting", { jobId, role: entry.role, running: this.#running });
      const promise = this.#runJob(entry)
        .catch((e: unknown) => {
          // #runJob never rejects by design; this is a last-resort guard.
          const msg = this.#safeErr(e);
          this.#deps.services.logger.error("delegate job crashed", { jobId, error: msg });
          try {
            this.#finishFailed(entry, msg);
          } catch {
            /* ignore */
          }
        })
        .finally(() => {
          this.#running = Math.max(0, this.#running - 1);
          this.#pump();
        });
      entry.promise = promise;
    }
  }

  #safeErr(e: unknown): string {
    const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    return truncateText(this.#deps.services.redactor.redactString(raw), MAX_ERROR_BYTES);
  }

  #setJobDb(jobId: string, patch: { status: string; resultJson?: string | null; error?: string | null; startedAt?: string | null; finishedAt?: string | null }): void {
    try {
      this.#deps.services.db.updateJob(jobId, patch);
    } catch (e) {
      this.#deps.services.logger.warn("delegate job db update failed", { jobId, error: this.#safeErr(e) });
    }
  }

  #finishFailed(entry: InternalJob, error: string): void {
    if (terminalStatus(entry.status)) return;
    entry.status = "failed";
    entry.error = error;
    this.#setJobDb(entry.jobId, { status: "failed", error, finishedAt: nowIso() });
  }

  #finishCancelled(entry: InternalJob, reason = "cancelled"): void {
    if (terminalStatus(entry.status)) return;
    entry.status = "cancelled";
    entry.error = reason;
    this.#setJobDb(entry.jobId, { status: "cancelled", error: reason, finishedAt: nowIso() });
  }

  async #ensureSubsystems(): Promise<{ executor: ExecRunner; evidence: EvidenceService; submission: SubmissionGate; storage: StorageManager }> {
    if (this.#subsystems) return this.#subsystems;
    const { services, config } = this.#deps;
    const logger = services.logger;
    let executor = this.#deps.executor;
    let evidence = this.#deps.evidence;
    let submission = this.#deps.submission;
    let storage = this.#deps.storage;
    const load = async (modPath: string, name: string): Promise<(...args: unknown[]) => unknown> => {
      let mod: unknown;
      try {
        mod = await import(/* @vite-ignore */ modPath);
      } catch (e) {
        throw new Error(`Subsystem unavailable (${modPath}): ${e instanceof Error ? e.message : String(e)}`);
      }
      const fn = (mod as Record<string, unknown>)[name];
      if (typeof fn !== "function") throw new Error(`Subsystem ${modPath} does not export ${name}()`);
      return fn as (...args: unknown[]) => unknown;
    };
    if (!executor) {
      const createExecRunner = (await load("../tools/exec.js", "createExecRunner")) as (opts: { binaryPath: string; config: AronaConfig; logger: typeof logger; allowNonRootDev?: boolean }) => ExecRunner;
      const bin = process.env.ARONA_EXEC_BIN && process.env.ARONA_EXEC_BIN.trim()
        ? process.env.ARONA_EXEC_BIN
        : (await import("node:fs")).existsSync("/usr/local/bin/arona-exec")
          ? "/usr/local/bin/arona-exec"
          : join(process.cwd(), "crates", "arona-exec", "target", "release", "arona-exec");
      executor = createExecRunner({ binaryPath: bin, config, logger, allowNonRootDev: config.isolation.allowNonRootDev });
    }
    if (!evidence) {
      const createEvidenceService = (await load("../tools/evidence.js", "createEvidenceService")) as (deps: { services: AronaServices }) => EvidenceService;
      evidence = createEvidenceService({ services });
    }
    if (!submission) {
      const createSubmissionGate = (await load("../controller/submission.js", "createSubmissionGate")) as (deps: { services: AronaServices; evidence?: EvidenceService }) => SubmissionGate;
      submission = createSubmissionGate({ services, evidence });
    }
    if (!storage) {
      const createStorageManager = (await load("../state/artifacts.js", "createStorageManager")) as (deps: { services: AronaServices }) => StorageManager;
      storage = createStorageManager({ services });
    }
    this.#subsystems = { executor, evidence, submission, storage };
    return this.#subsystems;
  }

  async #runJob(entry: InternalJob): Promise<void> {
    const { services, config, runtime, model } = this.#deps;
    const challenge = this.#deps.challenge as ChallengeContext;
    const db = services.db;
    const jobId = entry.jobId;

    if (this.#closed) {
      this.#finishCancelled(entry, "cancelled");
      return;
    }
    if (Date.now() >= this.#deps.budget.deadlineMs) {
      this.#finishFailed(entry, "task_deadline_reached");
      return;
    }

    const startedAtMs = Date.now();
    const startedIso = nowIso();
    const jobDeadlineMs = Math.min(this.#deps.budget.deadlineMs, startedAtMs + this.#perJobDeadlineCapMs);
    entry.status = "running";
    entry.controller = new AbortController();
    this.#setJobDb(jobId, { status: "running", startedAt: startedIso });

    const sessionId = randomId("sess_");
    let handle: AronaSessionHandle | undefined;
    let unsubscribe: (() => void) | undefined;
    let tracker: ReturnType<typeof trackSessionUsage> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const evidenceIds = new Set<string>();
    const sessionToolCallIds = new Set<string>();
    let abortReason: "timeout" | "cancelled" | "turns" | "tokens" | undefined;
    const requestAbort = (reason: NonNullable<typeof abortReason>): void => {
      if (abortReason) return;
      abortReason = reason;
      try {
        void handle?.session.abort().catch(() => {});
      } catch {
        /* ignore */
      }
    };

    try {
      const { executor, evidence, submission, storage } = await this.#ensureSubsystems();
      const addresses: string[] = [];
      for (const a of [...(challenge.challenge.addresses ?? [])]) {
        if (!addresses.includes(a)) addresses.push(a);
      }
      const prompt = buildSpecialistPrompt(entry.role, entry.task, {
        uniqueCode: challenge.challenge.uniqueCode,
        ...(challenge.challenge.name ? { challengeName: challenge.challenge.name } : {}),
        ...(challenge.challenge.descriptionText ? { descriptionText: truncateText(challenge.challenge.descriptionText, 12 * 1024) } : {}),
        addresses,
        ...(entry.contextHint ? { contextHint: entry.contextHint } : {}),
      });

      const toolEvents: ToolBuildDeps["onToolEvent"] = (ev) => {
        if (ev.type === "start") sessionToolCallIds.add(ev.toolCallId);
        else if (ev.type === "end") sessionToolCallIds.add(ev.toolCallId);
      };

      handle = (
        await createAronaSession(
          {
            services,
            config,
            runtime,
            model,
            ...(this.#deps.toolFactory ? { toolFactory: this.#deps.toolFactory } : {}),
            ...(this.#deps.skillsDir ? { skillsDir: this.#deps.skillsDir } : {}),
          },
          {
            role: "specialist",
            specialistRole: entry.role,
            challenge,
            sessionId,
            executor,
            evidence,
            submission,
            storage,
            onToolEvent: toolEvents,
            ...(this.#deps.agentDirRoot ? { agentDirRoot: this.#deps.agentDirRoot } : {}),
          },
        )
      ).handle;

      try {
        db.createSession({
          id: sessionId,
          challenge_id: this.#challengeId,
          role: "specialist",
          pi_session_path: handle.sessionFile ?? null,
          status: "active",
          turns: 0,
          tokens_in: 0,
          tokens_out: 0,
          cost_json: "{}",
          handoff_json: JSON.stringify({ jobId, specialistRole: entry.role }),
          created_at: startedIso,
          updated_at: startedIso,
        });
      } catch (e) {
        services.logger.warn("specialist session row insert failed", { jobId, error: this.#safeErr(e) });
      }

      // Usage/evidence tracker + budget enforcement listener.
      tracker = trackSessionUsage(handle.session, (ev: AgentSessionEvent) => {
        try {
          if (ev.type === "tool_execution_start") {
            sessionToolCallIds.add(ev.toolCallId);
          } else if (ev.type === "tool_execution_end") {
            sessionToolCallIds.add(ev.toolCallId);
            extractEvidenceIdsFromResult((ev as { result?: unknown }).result, evidenceIds);
          }
          if (this.#closed) {
            requestAbort("cancelled");
            return;
          }
          if (tracker) {
            if (tracker.turns > this.#perJobMaxTurns) requestAbort("turns");
            else if (tracker.tokensIn + tracker.tokensOut > this.#perJobMaxTokens) requestAbort("tokens");
            else if (Date.now() >= jobDeadlineMs) requestAbort("timeout");
          }
        } catch {
          /* never let listener break the loop */
        }
      });
      unsubscribe = tracker.unsubscribe;

      // Watchdog for wall-clock deadline.
      const remaining = Math.max(0, jobDeadlineMs - Date.now());
      watchdog = setTimeout(() => {
        requestAbort("timeout");
      }, remaining);
      watchdog.unref?.();

      // Parent abort signal propagation: handled via manager.abortAll -> entry.controller.abort().
      const onManagerAbort = (): void => {
        requestAbort("cancelled");
      };
      entry.controller.signal.addEventListener("abort", onManagerAbort, { once: true });
      if (entry.controller.signal.aborted) requestAbort("cancelled");

      if (Date.now() >= jobDeadlineMs) requestAbort("timeout");
      if (!abortReason) {
        await handle.session.prompt(prompt);
      }

      // After prompt resolves: finalize.
      const turns = tracker.turns;
      const tokensIn = tracker.tokensIn;
      const tokensOut = tracker.tokensOut;

      // DB fallback: evidence rows created for this challenge during the job by this session's tool calls.
      try {
        const rows = db.listEvidence(this.#challengeId);
        for (const r of rows) {
          if (r.created_at >= startedIso && sessionToolCallIds.has(r.source_tool_call_id)) evidenceIds.add(r.id);
        }
      } catch {
        /* best effort */
      }

      // Update the specialist session row.
      const sessionStatus = abortReason === "cancelled" ? "cancelled" : abortReason ? "aborted" : "completed";
      try {
        secureSessionFile(handle.sessionFile);
        db.updateSessionUsage(sessionId, {
          turns,
          tokensIn,
          tokensOut,
          status: sessionStatus,
          handoffJson: JSON.stringify({ jobId, specialistRole: entry.role, evidenceIds: [...evidenceIds] }),
        });
      } catch (e) {
        services.logger.warn("specialist session row update failed", { jobId, error: this.#safeErr(e) });
      }

      const statusNow = this.#closed ? "cancelled" : abortReason === "cancelled" ? "cancelled" : abortReason ? "failed" : "done";
      if (statusNow === "cancelled") {
        this.#finishCancelled(entry, "cancelled");
      } else if (statusNow === "failed") {
        this.#finishFailed(entry, abortReason === "timeout" ? "delegate_timeout" : `delegate_${abortReason}`);
      } else {
        const rawSummary = handle.session.getLastAssistantText() ?? "";
        const summary = truncateText(services.redactor.redactString(rawSummary.trim()), MAX_DELEGATE_SUMMARY_BYTES);
        const resultJson: JsonObject = { summary, evidenceIds: [...evidenceIds] };
        entry.status = "done";
        entry.resultJson = resultJson;
        this.#setJobDb(jobId, { status: "done", resultJson: JSON.stringify(resultJson), finishedAt: nowIso() });
        services.logger.info("delegate done", { jobId, role: entry.role, evidenceCount: evidenceIds.size, turns });
      }
    } catch (e) {
      // Session creation / prompt failure.
      const errMsg = this.#safeErr(e);
      if (abortReason === "cancelled" || this.#closed) {
        this.#finishCancelled(entry, "cancelled");
      } else if (abortReason) {
        this.#finishFailed(entry, abortReason === "timeout" ? "delegate_timeout" : `delegate_${abortReason}`);
      } else {
        this.#finishFailed(entry, `delegate_error: ${errMsg}`);
      }
      services.logger.warn("delegate job failed", { jobId, role: entry.role, error: errMsg });
      try {
        if (handle) {
          db.updateSessionUsage(sessionId, { status: "failed" });
        }
      } catch {
        /* ignore */
      }
    } finally {
      if (watchdog) clearTimeout(watchdog);
      try {
        unsubscribe?.();
      } catch {
        /* ignore */
      }
      try {
        tracker?.unsubscribe();
      } catch {
        /* ignore */
      }
      try {
        handle?.dispose();
      } catch {
        /* ignore */
      }
      entry.controller = undefined;
    }
  }

  /** Wait until a job reaches done/failed/cancelled or timeoutMs elapses. */
  async wait(jobId: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<DelegateWaitResult & { message?: string }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const entry = this.#jobs.get(jobId);
      if (entry) {
        const out = this.#toWaitResult(entry);
        if (terminalStatus(entry.status)) return out;
        if (signal?.aborted) return { ...out, message: "wait aborted by signal" };
        if (Date.now() >= deadline) return { ...out, message: `wait timeout: job still ${entry.status}` };
        await sleep(Math.min(this.#pollMs, Math.max(1, deadline - Date.now())));
        continue;
      }
      // Not created by this manager: consult DB (e.g. reloaded state).
      const row = this.#deps.services.db.getJob(jobId);
      if (!row) return { jobId, status: "unknown", error: "unknown job id" };
      const out = this.#dbRowToWaitResult(row);
      if (terminalStatus(row.status as InternalJob["status"])) return out;
      if (signal?.aborted) return { ...out, message: "wait aborted by signal" };
      if (Date.now() >= deadline) return { ...out, message: `wait timeout: job still ${row.status}` };
      await sleep(Math.min(this.#pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  #toWaitResult(entry: InternalJob): DelegateWaitResult {
    if (entry.status === "done") {
      const result = entry.resultJson ?? {};
      const summary = typeof result["summary"] === "string" ? result["summary"] : "";
      const ev = result["evidenceIds"];
      const evidenceIds = Array.isArray(ev) ? ev.filter((x): x is string => typeof x === "string") : [];
      return { jobId: entry.jobId, status: "done", summary, evidenceIds, result };
    }
    if (entry.status === "failed") {
      return { jobId: entry.jobId, status: "failed", error: entry.error ?? "delegate_failed" };
    }
    if (entry.status === "cancelled") {
      return { jobId: entry.jobId, status: "cancelled", error: entry.error ?? "cancelled" };
    }
    return { jobId: entry.jobId, status: entry.status };
  }

  #dbRowToWaitResult(row: JobRow): DelegateWaitResult {
    const status = row.status as DelegateWaitResult["status"];
    if (status === "done") {
      let result: JsonObject = {};
      try {
        const parsed: unknown = row.result_json ? JSON.parse(row.result_json) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed as JsonObject;
      } catch {
        result = {};
      }
      const summary = typeof result["summary"] === "string" ? result["summary"] : "";
      const ev = result["evidenceIds"];
      const evidenceIds = Array.isArray(ev) ? ev.filter((x): x is string => typeof x === "string") : [];
      return { jobId: row.id, status: "done", summary, evidenceIds, result };
    }
    if (status === "failed" || status === "cancelled") {
      return { jobId: row.id, status, error: row.error ?? status };
    }
    return { jobId: row.id, status: status === "queued" || status === "running" ? status : "unknown" };
  }

  /** Inspect a job (in-memory or DB). */
  getJob(jobId: string): DelegateWaitResult {
    const entry = this.#jobs.get(jobId);
    if (entry) return this.#toWaitResult(entry);
    const row = this.#deps.services.db.getJob(jobId);
    return row ? this.#dbRowToWaitResult(row) : { jobId, status: "unknown" };
  }

  listJobIds(): string[] {
    return [...this.#jobs.keys()];
  }

  /**
   * Cancel all queued and running jobs; awaits active job cleanup. Used by commander cleanup.
   * Idempotent.
   */
  async abortAll(): Promise<void> {
    this.#closed = true;
    this.#materializeQueued();
    if (this.#abortPromise) return this.#abortPromise;
    const promised: Promise<void>[] = [];
    // Cancel queued first so they never start.
    for (const jobId of this.#queue.splice(0)) {
      const entry = this.#jobs.get(jobId);
      if (entry && entry.status === "queued") this.#finishCancelled(entry, "cancelled");
    }
    for (const entry of this.#jobs.values()) {
      if (entry.status === "running") {
        try {
          entry.controller?.abort();
        } catch {
          /* ignore */
        }
        if (entry.promise) promised.push(entry.promise.catch(() => {}));
      } else if (entry.status === "queued") {
        this.#finishCancelled(entry, "cancelled");
      }
    }
    this.#abortPromise = (async () => {
      await Promise.all(promised);
    })();
    return this.#abortPromise;
  }
}

/** Create a per-challenge delegate manager for the commander. */
export function createDelegateManager(deps: DelegateManagerDeps): DelegateManagerImpl {
  return new DelegateManagerImpl(deps);
}

export { EXPECTED_SPECIALIST_TOOLS };
