/**
 * Commander runner: one isolated Pi session per challenge, with bounded specialists,
 * budget enforcement, evidence-bound submission via the tool layer, and deterministic
 * outcome derivation from DB state + task_finish callback.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { nowIso, randomId } from "../state/db.js";
import type { AronaConfig } from "../config.js";
import type {
  AronaServices,
  ChallengeContext,
  CommanderOutcome,
  CommanderRunner,
  DelegateManager,
  EvidenceService,
  ExecRunner,
  SubmissionGate,
  StorageManager,
  ToolBuildDeps,
  WorkspaceLayout,
} from "../contracts.js";
import type { Logger } from "../logger.js";
import type { JsonObject, SpecialistRole } from "../types.js";
import type { AgentSessionEvent, ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import { SessionBudget } from "../controller/budgets.js";
import { createAronaModelRuntime } from "./provider.js";
import {
  createAronaSession,
  EXPECTED_COMMANDER_TOOLS,
  secureSessionFile,
  trackSessionUsage,
  type AronaSessionHandle,
  type ToolFactory,
} from "./session-factory.js";
import { DelegateManagerImpl, DEFAULT_JOB_DEADLINE_CAP_MS } from "./delegates.js";
import { buildTaskPrompt, truncateText } from "../prompts/system.js";

const MAX_SUMMARY_BYTES = 4 * 1024;

/** Context passed to injectable subsystem factories (tests / custom wiring). */
export interface SubsystemContext {
  services: AronaServices;
  config: AronaConfig;
  logger: Logger;
  challenge: ChallengeContext;
  binaryPath: string;
}

export interface CommanderRunnerDeps {
  services: AronaServices;
  config: AronaConfig;
  logger?: Logger;
  toolFactory?: ToolFactory;
  /** Optional pre-built runtime/model (tests or shared runtime). If omitted, lazily created. */
  modelRuntime?: { runtime: ModelRuntime; model: Model<any>; dispose(): Promise<void> };
  /** Optional overrides for tests or custom wiring. */
  execRunnerFactory?: (ctx: SubsystemContext) => ExecRunner | Promise<ExecRunner>;
  evidenceFactory?: (ctx: SubsystemContext) => EvidenceService | Promise<EvidenceService>;
  submissionFactory?: (ctx: SubsystemContext, evidence: EvidenceService) => SubmissionGate | Promise<SubmissionGate>;
  storageFactory?: (ctx: SubsystemContext) => StorageManager | Promise<StorageManager>;
  /** Override the executor binary path (defaults to ARONA_EXEC_BIN or repo release path). */
  execBinaryPath?: string;
  /** Optional per-job delegate caps (tests). */
  delegatePerJobDeadlineCapMs?: number;
  delegatePerJobMaxTurns?: number;
  delegatePerJobMaxTokens?: number;
  /** Optional skills dir override. */
  skillsDir?: string;
  /** Optional agent dir root override (tests). */
  agentDirRoot?: string;
  /** Optional auth dir override for provider creation (tests). */
  authDir?: string;
  /** Optional quiet flag: when false (default), logger emits event summaries only. */
}

export interface ActiveChallenge {
  manager?: DelegateManagerImpl;
  handle?: AronaSessionHandle;
  unsubscribe?: () => void;
  watchdog?: ReturnType<typeof setTimeout>;
  abortController?: AbortController;
  finished: boolean;
}

/**
 * Lazily load subsystem factories from the tool/controller/state layers so the agent layer
 * compiles independently (worker-A/C own those modules). Dynamic specifiers are kept in
 * variables; tests inject explicit factories.
 */
async function loadFactory<T>(modulePath: string, exportName: string): Promise<T> {
  let mod: unknown;
  try {
    mod = await import(/* @vite-ignore */ modulePath);
  } catch (e) {
    throw new Error(`Subsystem unavailable (${modulePath}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const fn = (mod as Record<string, unknown>)[exportName];
  if (typeof fn !== "function") throw new Error(`Subsystem ${modulePath} does not export ${exportName}()`);
  return fn as T;
}

function resolveExecBinaryPath(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit;
  const fromEnv = process.env.ARONA_EXEC_BIN;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  // Installed location in the runtime image (matches doctor's default), then local release build.
  const installed = "/usr/local/bin/arona-exec";
  if (existsSync(installed)) return installed;
  return join(process.cwd(), "crates", "arona-exec", "target", "release", "arona-exec");
}

export class CommanderRunnerImpl implements CommanderRunner {
  readonly #deps: CommanderRunnerDeps;
  readonly #logger: Logger;
  readonly #active = new Map<string, ActiveChallenge>();
  #runtimePromise: Promise<{ runtime: ModelRuntime; model: Model<any>; dispose(): Promise<void> }> | undefined;
  #runtimeOwned = false;
  #disposed = false;

  constructor(deps: CommanderRunnerDeps) {
    this.#deps = deps;
    this.#logger = deps.logger ?? deps.services.logger;
  }

  #getRuntime(): Promise<{ runtime: ModelRuntime; model: Model<any>; dispose(): Promise<void> }> {
    if (this.#deps.modelRuntime) return Promise.resolve(this.#deps.modelRuntime);
    if (!this.#runtimePromise) {
      this.#runtimeOwned = true;
      this.#runtimePromise = createAronaModelRuntime(this.#deps.config, {
        ...(this.#deps.services.redactor ? { redactor: this.#deps.services.redactor } : {}),
        ...(this.#deps.authDir ? { authDir: this.#deps.authDir } : {}),
      });
    }
    return this.#runtimePromise;
  }

  #subsystemContext(challenge: ChallengeContext, logger: Logger = this.#logger): SubsystemContext {
    return {
      services: this.#deps.services,
      config: this.#deps.config,
      logger,
      challenge,
      binaryPath: resolveExecBinaryPath(this.#deps.execBinaryPath),
    };
  }

  async #makeExecutor(ctx: SubsystemContext): Promise<ExecRunner> {
    if (this.#deps.execRunnerFactory) return this.#deps.execRunnerFactory(ctx);
    const createExecRunner = await loadFactory<
      (opts: { binaryPath: string; config: AronaConfig; logger: Logger; allowNonRootDev?: boolean }) => ExecRunner
    >("../tools/exec.js", "createExecRunner");
    return createExecRunner({
      binaryPath: ctx.binaryPath,
      config: this.#deps.config,
      logger: ctx.logger,
      allowNonRootDev: this.#deps.config.isolation.allowNonRootDev,
    });
  }

  async #makeEvidence(ctx: SubsystemContext): Promise<EvidenceService> {
    if (this.#deps.evidenceFactory) return this.#deps.evidenceFactory(ctx);
    const createEvidenceService = await loadFactory<(deps: { services: AronaServices }) => EvidenceService>("../tools/evidence.js", "createEvidenceService");
    return createEvidenceService({ services: this.#deps.services });
  }

  async #makeSubmission(ctx: SubsystemContext, evidence: EvidenceService): Promise<SubmissionGate> {
    if (this.#deps.submissionFactory) return this.#deps.submissionFactory(ctx, evidence);
    const createSubmissionGate = await loadFactory<
      (deps: { services: AronaServices; evidence?: EvidenceService; verifierRequired?: boolean; maxSubmissionsPerTask?: number }) => SubmissionGate
    >("../controller/submission.js", "createSubmissionGate");
    return createSubmissionGate({ services: this.#deps.services, evidence });
  }

  async #makeStorage(ctx: SubsystemContext): Promise<StorageManager> {
    if (this.#deps.storageFactory) return this.#deps.storageFactory(ctx);
    const createStorageManager = await loadFactory<(deps: { services: AronaServices }) => StorageManager>("../state/artifacts.js", "createStorageManager");
    return createStorageManager({ services: this.#deps.services });
  }

  /** Run one challenge's commander + delegates to completion. Never throws for normal task errors. */
  async runChallenge(ctx: ChallengeContext, signal: AbortSignal): Promise<CommanderOutcome> {
    const { services, config } = this.#deps;
    const db = services.db;
    const logger = this.#logger.child({ challengeId: ctx.challengeId, uniqueCode: ctx.challenge.uniqueCode });
    const challengeId = ctx.challengeId;

    // --- Set up shared services/tools (lazy imports for tool layer). ---
    let handle: AronaSessionHandle | undefined;
    let manager: DelegateManagerImpl | undefined;
    let unsubscribe: (() => void) | undefined;
    let tracker: ReturnType<typeof trackSessionUsage> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let abortController: AbortController | undefined;
    let finishSignal: { status: "completed" | "budget_exhausted" | "failed"; summary: string; error?: string } | undefined;
    let budgetExceeded = false;
    let signalAborted = false;
    let authError: string | undefined;
    const active: ActiveChallenge = { finished: false };
    this.#active.set(challengeId, active);

    const runStartedIso = nowIso();
    const commandSessionId = randomId("sess_");
    let deterministicAbort = false;

    try {
      // Prepare directories defensively (scheduler does this, tests may not).
      for (const dir of [ctx.workspace.root, ctx.workspace.scratch, ctx.workspace.artifacts, ctx.workspace.home, ctx.workspace.tmp, ctx.sessionDir]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      try {
        chmodSync(ctx.sessionDir, 0o700);
      } catch {
        /* best effort */
      }

      const rt = await this.#getRuntime();
      const subCtx = this.#subsystemContext(ctx, logger);
      const [executor, evidence, storage] = await Promise.all([this.#makeExecutor(subCtx), this.#makeEvidence(subCtx), this.#makeStorage(subCtx)]);
      const rawSubmission = await this.#makeSubmission(subCtx, evidence);
      // Wrap the submission gate to capture AuthError (401/403) from the benchmark API without
      // letting the tool layer swallow it silently. The error is still propagated to the tool.
      const submission: SubmissionGate = {
        submit: async (...args) => {
          try {
            return await rawSubmission.submit(...args);
          } catch (e) {
            if (isAuthFailure(e)) authError = "AuthError";
            throw e;
          }
        },
      };

      // Check already-expired budget before starting the model loop.
      if (Date.now() >= ctx.deadlineMs) {
        budgetExceeded = true;
      }

      // Delegate manager (bounded depth 1).
      manager = new DelegateManagerImpl({
        services,
        config,
        runtime: rt.runtime,
        model: rt.model,
        challenge: ctx,
        workspace: ctx.workspace,
        sessionDir: ctx.sessionDir,
        parentSessionId: commandSessionId,
        specialistConcurrency: config.runtime.specialistConcurrency,
        budget: { deadlineMs: ctx.deadlineMs },
        ...(this.#deps.toolFactory ? { toolFactory: this.#deps.toolFactory } : {}),
        executor,
        evidence,
        submission,
        storage,
        ...(this.#deps.delegatePerJobDeadlineCapMs !== undefined ? { perJobDeadlineCapMs: this.#deps.delegatePerJobDeadlineCapMs } : { perJobDeadlineCapMs: DEFAULT_JOB_DEADLINE_CAP_MS }),
        ...(this.#deps.delegatePerJobMaxTurns !== undefined ? { perJobMaxTurns: this.#deps.delegatePerJobMaxTurns } : {}),
        ...(this.#deps.delegatePerJobMaxTokens !== undefined ? { perJobMaxTokens: this.#deps.delegatePerJobMaxTokens } : {}),
        ...(this.#deps.skillsDir ? { skillsDir: this.#deps.skillsDir } : {}),
        ...(this.#deps.agentDirRoot ? { agentDirRoot: this.#deps.agentDirRoot } : {}),
      });
      active.manager = manager;

      // Budget tracker derived from the task deadline (turns/tokens from a soft formula).
      const grantedSeconds = Math.max(1, Math.floor((ctx.deadlineMs - Date.now()) / 1000));
      const budget = new SessionBudget({
        maxTurns: Math.max(8, Math.min(80, Math.floor(grantedSeconds / 20) + 8)),
        maxTokens: Math.max(300_000, Math.min(12_000_000, grantedSeconds * 5_000)),
      });

      // Status closure for arona_task_status.
      const submissionCounts = (): { accepted: number; submitted: number } => {
        try {
          const rows = db.listSubmissions(challengeId);
          let accepted = 0;
          let submitted = 0;
          for (const r of rows) {
            if (r.inferred_result === "gate_rejected" || r.inferred_result === "duplicate") continue;
            submitted += 1;
            if (r.inferred_result === "accepted") accepted += 1;
          }
          return { accepted, submitted };
        } catch {
          return { accepted: 0, submitted: 0 };
        }
      };
      const getStatus = (): { status: string; flagsAccepted: number; flagsSubmitted: number; turns: number; remainingMs: number } => {
        const c = submissionCounts();
        return {
          status: Date.now() >= ctx.deadlineMs ? "budget_exhausted" : "active",
          flagsAccepted: c.accepted,
          flagsSubmitted: c.submitted,
          turns: tracker?.turns ?? 0,
          remainingMs: Math.max(0, ctx.deadlineMs - Date.now()),
        };
      };

      const onFinish: ToolBuildDeps["onFinish"] = (input) => {
        if (finishSignal) return;
        const summary = truncateText(services.redactor.redactString(String(input.summary ?? "")).trim(), MAX_SUMMARY_BYTES);
        finishSignal = {
          status: input.status === "failed" ? "failed" : input.status === "budget_exhausted" ? "budget_exhausted" : "completed",
          summary,
        };
        logger.info("commander task_finish", { status: finishSignal.status });
        // Stop the agent loop promptly. arona_task_finish invokes this synchronously from inside
        // tool execute, so defer the abort to a microtask: the tool result is recorded first and
        // Pi's session.abort() aborts the run signal before the next upstream model request starts.
        queueMicrotask(() => {
          if (!finishSignal) return;
          try {
            void handle?.session.abort().catch(() => {});
          } catch {
            /* ignore */
          }
        });
      };

      // Create the commander Pi session.
      const built = await createAronaSession(
        {
          services,
          config,
          runtime: rt.runtime,
          model: rt.model,
          ...(this.#deps.toolFactory ? { toolFactory: this.#deps.toolFactory } : {}),
          ...(this.#deps.skillsDir ? { skillsDir: this.#deps.skillsDir } : {}),
        },
        {
          role: "commander",
          challenge: ctx,
          sessionId: commandSessionId,
          delegate: manager as unknown as DelegateManager,
          onFinish,
          getStatus,
          executor,
          evidence,
          submission,
          storage,
          ...(this.#deps.agentDirRoot ? { agentDirRoot: this.#deps.agentDirRoot } : {}),
        },
      );
      handle = built.handle;
      active.handle = handle;
      const session = handle.session;

      // Persist commander session row (sessions table).
      try {
        db.createSession({
          id: commandSessionId,
          challenge_id: challengeId,
          role: "commander",
          pi_session_path: handle.sessionFile ?? null,
          status: "active",
          turns: 0,
          tokens_in: 0,
          tokens_out: 0,
          cost_json: "{}",
          handoff_json: null,
          created_at: runStartedIso,
          updated_at: runStartedIso,
        });
      } catch (e) {
        logger.warn("commander session row insert failed", { error: e instanceof Error ? e.message : String(e) });
      }

      // Budget / deadline enforcement.
      const triggerAbort = (reason: "budget" | "signal"): void => {
        if (reason === "budget") budgetExceeded = true;
        if (reason === "signal") signalAborted = true;
        deterministicAbort = true;
        try {
          void session.abort().catch(() => {});
        } catch {
          /* ignore */
        }
      };

      abortController = new AbortController();
      active.abortController = abortController;
      const onSignalAbort = (): void => triggerAbort("signal");
      if (signal.aborted) onSignalAbort();
      else signal.addEventListener("abort", onSignalAbort, { once: true });
      active.unsubscribe = () => signal.removeEventListener("abort", onSignalAbort);

      // Watchdog at deadline (+ small grace so in-flight tool calls get aborted promptly).
      const remainingMs = Math.max(0, ctx.deadlineMs - Date.now());
      watchdog = setTimeout(() => triggerAbort("budget"), remainingMs);
      watchdog.unref?.();
      active.watchdog = watchdog;

      // Event tracking: usage/turn budget + audit event types (no content).
      tracker = trackSessionUsage(session, (ev: AgentSessionEvent) => {
        try {
          if (ev.type === "turn_end") {
            budget.addTurn();
            if (budget.isHardExceeded()) triggerAbort("budget");
            else if (Date.now() >= ctx.deadlineMs) triggerAbort("budget");
          } else if (ev.type === "message_end") {
            const msg = ev.message as { role?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number } };
            if (msg.role === "assistant" && msg.usage) {
              budget.addUsage(Math.max(0, msg.usage.input ?? 0), Math.max(0, msg.usage.output ?? 0));
            }
            if (budget.isHardExceeded()) triggerAbort("budget");
            else if (Date.now() >= ctx.deadlineMs) triggerAbort("budget");
            if (msg.role === "assistant" && (msg.stopReason === "error" || msg.stopReason === "aborted")) {
              if (msg.stopReason === "aborted") {
                // external or budget abort; keep flags
              }
            }
          } else if (ev.type === "tool_execution_end") {
            logger.debug("tool_end", { tool: ev.toolName, isError: ev.isError });
            if (Date.now() >= ctx.deadlineMs) triggerAbort("budget");
          }
        } catch {
          /* never break the loop */
        }
      });
      unsubscribe = tracker.unsubscribe;
      active.unsubscribe = () => {
        try {
          unsubscribe?.();
        } catch {
          /* ignore */
        }
        try {
          signal.removeEventListener("abort", onSignalAbort);
        } catch {
          /* ignore */
        }
      };

      // Build initial task prompt and run the loop (unless already over budget/aborted).
      if (!budgetExceeded && !signalAborted && !finishSignal) {
        const initialPrompt = buildTaskPrompt(ctx.challenge, ctx.challenge.addresses);
        try {
          await session.prompt(initialPrompt);
        } catch (e) {
          // A prompt error is likely an auth/network failure at the model layer; record as failed.
          const msg = services.redactor.redactString(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
          logger.error("commander prompt failed", { error: truncateText(msg, 500) });
          if (!finishSignal && !budgetExceeded && !signalAborted) {
            finishSignal = { status: "failed", summary: truncateText(msg, MAX_SUMMARY_BYTES), error: msg };
          }
        }
      }

      // Ensure session file permissions are 0600 once persisted and capture final path.
      const sessionFile = handle.sessionFile ?? undefined;
      secureSessionFile(sessionFile);

      // Persist final commander session usage/status.
      const finalTurns = tracker.turns;
      const tokensIn = tracker.tokensIn;
      const tokensOut = tracker.tokensOut;
      const sessionStatus = finishSignal?.status === "completed" ? "completed" : budgetExceeded ? "budget_exhausted" : signalAborted ? "aborted" : finishSignal ? finishSignal.status : "completed";
      try {
        db.updateSessionUsage(commandSessionId, {
          turns: finalTurns,
          tokensIn,
          tokensOut,
          status: sessionStatus,
          handoffJson: JSON.stringify({
            outcome: finishSignal?.status ?? (budgetExceeded ? "budget_exhausted" : signalAborted ? "aborted" : "completed"),
            turns: finalTurns,
          }),
        });
        if (sessionFile) {
          try {
            db.prepare("UPDATE sessions SET pi_session_path = ? WHERE id = ?").run(sessionFile, commandSessionId);
          } catch {
            /* ignore */
          }
        }
      } catch (e) {
        logger.warn("commander session row update failed", { error: e instanceof Error ? e.message : String(e) });
      }

      // --- Derive flags counters from DB submissions. ---
      const submissionRows = db.listSubmissions(challengeId);
      let flagsAccepted = 0;
      let flagsSubmitted = 0;
      for (const r of submissionRows) {
        if (r.inferred_result === "gate_rejected" || r.inferred_result === "duplicate") continue;
        flagsSubmitted += 1;
        if (r.inferred_result === "accepted") flagsAccepted += 1;
      }
      // Also reflect platform-declared counts if they are higher (list refresh by submission gate).
      try {
        const chRow = db.getChallenge(ctx.runId, ctx.challenge.uniqueCode);
        if (chRow && typeof chRow.flags_correct === "number" && chRow.flags_correct > flagsAccepted) {
          flagsAccepted = chRow.flags_correct;
        }
      } catch {
        /* best effort */
      }

      // Evidence ids recorded for this challenge (bounded list for the outcome).
      let evidenceIds: string[] = [];
      try {
        evidenceIds = db
          .listEvidence(challengeId)
          .slice(-100)
          .map((r) => r.id);
      } catch {
        /* best effort */
      }

      // --- Determine outcome. ---
      let outcome: CommanderOutcome;
      if (finishSignal) {
        const status = finishSignal.status;
        outcome = {
          status,
          flagsAccepted,
          flagsSubmitted,
          summary: finishSignal.summary || `commander finished: ${status}`,
          evidenceIds,
          ...(status === "failed" && finishSignal.error ? { error: finishSignal.error } : {}),
        };
      } else if (budgetExceeded || deterministicAbort) {
        const status: CommanderOutcome["status"] = signalAborted && !budgetExceeded ? "aborted" : "budget_exhausted";
        let summary = "";
        try {
          summary = truncateText(services.redactor.redactString(session.getLastAssistantText() ?? "").trim(), MAX_SUMMARY_BYTES);
        } catch {
          summary = "";
        }
        outcome = {
          status,
          flagsAccepted,
          flagsSubmitted,
          summary: summary || `commander stopped: ${status}`,
          evidenceIds,
          ...(signalAborted ? { error: "aborted" } : {}),
        };
      } else if (flagsAccepted > 0) {
        const total = ctx.challenge.flagsTotal;
        const allDone = typeof total === "number" && total > 0 && flagsAccepted >= total;
        let summary = "";
        try {
          summary = truncateText(services.redactor.redactString(session.getLastAssistantText() ?? "").trim(), MAX_SUMMARY_BYTES);
        } catch {
          summary = "";
        }
        outcome = {
          status: "completed",
          flagsAccepted,
          flagsSubmitted,
          summary: summary || `accepted ${flagsAccepted} flag(s)`,
          evidenceIds,
        };
      } else {
        outcome = {
          status: "failed",
          flagsAccepted,
          flagsSubmitted,
          summary: "commander ended without calling arona_task_finish",
          evidenceIds,
          error: "no_finish_signal",
        };
      }

      // Normalize to contract fields.
      outcome = {
        ...outcome,
        summary: truncateText(services.redactor.redactString(outcome.summary).slice(0, MAX_SUMMARY_BYTES), MAX_SUMMARY_BYTES),
      };
      if (authError) {
        outcome = { ...outcome, status: "failed", error: "AuthError" };
      }
      logger.info("challenge outcome", { status: outcome.status, flagsAccepted: outcome.flagsAccepted, flagsSubmitted: outcome.flagsSubmitted, evidenceCount: outcome.evidenceIds.length });
      active.finished = true;
      return outcome;
    } catch (err) {
      // Unexpected infrastructure error: clean abort and report failed.
      const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const isAuth = isAuthFailure(err);
      const safe = truncateText(services.redactor.redactString(raw), MAX_ERROR_BYTES);
      logger.error("commander run failed", { error: safe, auth: isAuth });
      let flagsAccepted = 0;
      let flagsSubmitted = 0;
      try {
        for (const r of db.listSubmissions(challengeId)) {
          if (r.inferred_result === "gate_rejected" || r.inferred_result === "duplicate") continue;
          flagsSubmitted += 1;
          if (r.inferred_result === "accepted") flagsAccepted += 1;
        }
      } catch {
        /* ignore */
      }
      return {
        status: "failed",
        flagsAccepted,
        flagsSubmitted,
        summary: isAuth ? "authentication error" : "commander run failed",
        evidenceIds: [],
        error: isAuth ? "AuthError" : safe,
      };
    } finally {
      // Always: stop delegates, abort/stop session, cleanup timers/listeners, remove active entry.
      active.finished = true;
      try {
        if (watchdog) clearTimeout(watchdog);
      } catch {
        /* ignore */
      }
      try {
        active.unsubscribe?.();
      } catch {
        /* ignore */
      }
      try {
        tracker?.unsubscribe();
      } catch {
        /* ignore */
      }
      try {
        if (manager) await manager.abortAll();
      } catch (e) {
        logger.warn("delegate abortAll failed", { error: e instanceof Error ? e.message : String(e) });
      }
      try {
        if (handle) {
          secureSessionFile(handle.sessionFile);
          handle.dispose();
        }
      } catch {
        /* ignore */
      }
      this.#active.delete(challengeId);
    }
  }

  /** Cancel an active challenge's session/delegates and wait for cleanup. Idempotent. */
  async cleanup(challengeId: string): Promise<void> {
    const entry = this.#active.get(challengeId);
    if (!entry) return;
    try {
      entry.abortController?.abort();
    } catch {
      /* ignore */
    }
    try {
      await entry.manager?.abortAll();
    } catch {
      /* ignore */
    }
    try {
      const s = entry.handle?.session;
      if (s && s.isStreaming) await s.abort();
    } catch {
      /* ignore */
    }
  }

  /** Dispose shared model runtime. Called once at run end. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const id of [...this.#active.keys()]) {
      try {
        await this.cleanup(id);
      } catch {
        /* ignore */
      }
    }
    if (this.#runtimePromise) {
      try {
        const rt = await this.#runtimePromise;
        if (this.#runtimeOwned) await rt.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}

const MAX_ERROR_BYTES = 500;

/** Detect benchmark auth failures from error objects (by name/kind/status) without touching messages for secrets. */
function isAuthFailure(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const rec = e as { name?: unknown; kind?: unknown; status?: unknown };
  if (rec.name === "AuthError" || rec.kind === "auth") return true;
  if (rec.status === 401 || rec.status === 403) return true;
  return false;
}

/** Factory pinned by contracts.ts: createCommanderRunner(deps). */
export function createCommanderRunner(deps: CommanderRunnerDeps): CommanderRunner {
  return new CommanderRunnerImpl(deps);
}

export type { AronaConfig, AronaServices, ChallengeContext, CommanderOutcome, JsonObject, SpecialistRole, WorkspaceLayout };
