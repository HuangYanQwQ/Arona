import type { AronaDb } from "../state/db.js";
import { nowIso, randomId } from "../state/db.js";
import type { Logger } from "../logger.js";
import type { BenchmarkClient } from "../benchmark/client.js";
import { AuthError, CapacityUnavailable, ContractError, PlatformError, PrefixUnavailable, TransientError, isPlatformCapacityError, type NormalizedChallenge } from "../benchmark/types.js";
import { allocateTaskBudget, computeRunDeadline, type RunDeadline, type TaskBudget } from "./budgets.js";
import type { ChallengeContext, CommanderOutcome, CommanderRunner, WorkspaceLayout } from "../contracts.js";
import { mkdirSync, chmodSync, chownSync } from "node:fs";
import { join } from "node:path";
import type { AronaConfig } from "../config.js";
import { CHALLENGES_DIR_NAME, stableWorkspaceLayout } from "../state/layout.js";

export interface SchedulerDeps {
  config: AronaConfig;
  db: AronaDb;
  logger: Logger;
  benchmark: BenchmarkClient;
  commander: CommanderRunner;
  runId: string;
  /** Injectable clock + sleep for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ScheduledTaskResult {
  uniqueCode: string;
  status: "completed" | "partial" | "budget_exhausted" | "failed" | "aborted" | "capacity" | "skipped";
  flagsAccepted: number;
  flagsSubmitted: number;
  summary: string;
  error?: string;
}

export interface RunResult {
  runId: string;
  status: "completed" | "aborted" | "failed" | "timeout" | "prefix_unavailable" | "auth_failed";
  tasks: ScheduledTaskResult[];
  startedAt: string;
  finishedAt: string;
  error?: string;
  capacityBackoffCount: number;
}

export interface SchedulerOptions {
  /** Base delay for capacity backoff (tests). */
  capacityBaseBackoffMs?: number;
  /** Max capacity retries for one challenge before giving up (FAILED_RETRYABLE then skip). */
  maxCapacityRetries?: number;
  /** Max challenge attempts (start retries) before terminal failure. */
  maxStartAttempts?: number;
  /** Restrict to a single challenge code (solve mode); other challenges are left untouched. */
  onlyUniqueCode?: string;
  /** Per-task soft budget cap in seconds (default: min(runTimeout, 1800)). */
  taskMaxSeconds?: number;
  /** Retry failed challenges in later rounds until deadline (solve mode). Default false. */
  retryUnfinished?: boolean;
  /** Optional per-task retry limit when retryUnfinished is true. */
  maxRoundsPerChallenge?: number;
  /** Delay (ms) between retry rounds; defaults to min(5000, remaining). Capped by remaining time. */
  roundGapMs?: number;
  /**
   * Pre-started addresses (from an external driver such as the Python SDK which already called
   * start_challenge). When set, the scheduler skips benchmark start and never closes (the
   * external driver owns container lifecycle). Applies only to `onlyUniqueCode`.
   */
  prestartedAddresses?: string[];
}

/** Deterministic internal id for a challenge/run to avoid path traversal from untrusted unique_code. */
function safeIdFrom(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `c${h.toString(16).padStart(8, "0")}-${input.length}`;
}

export class Scheduler {
  readonly #deps: SchedulerDeps;
  readonly #opts: SchedulerOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  aborted = false;
  #activeCount = 0;
  #concurrentLimit: number;
  capacityBackoffCount = 0;

  constructor(deps: SchedulerDeps, opts: SchedulerOptions = {}) {
    this.#deps = deps;
    this.#opts = opts;
    this.#now = deps.now ?? (() => Date.now());
    this.#sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#concurrentLimit = deps.config.runtime.taskConcurrency;
  }

  abort(): void {
    this.aborted = true;
    this.#deps.logger.warn("scheduler abort requested");
  }

  get activeCount(): number {
    return this.#activeCount;
  }

  /** Lower concurrency on platform pressure; never below 1. */
  lowerConcurrency(): void {
    if (this.#concurrentLimit > 1) {
      this.#concurrentLimit -= 1;
      this.#deps.logger.warn("concurrency lowered", { concurrency: this.#concurrentLimit });
    }
  }

  /**
   * Run the scheduler loop until all discovered challenges reach terminal state or run deadline.
   */
  async run(signal: AbortSignal): Promise<RunResult> {
    const { config, db, logger, benchmark, runId } = this.#deps;
    const startedAtIso = nowIso();
    const runDeadline = computeRunDeadline(this.#now(), config.runtime.runTimeoutSeconds, 30);
    // Restart/reload recovery: reuse an existing run row for the same runId instead of failing.
    if (!db.getRun(runId)) {
      db.createRun(runId, {
        taskConcurrency: config.runtime.taskConcurrency,
        specialistConcurrency: config.runtime.specialistConcurrency,
        modelConcurrency: config.runtime.modelConcurrency,
        runTimeoutSeconds: config.runtime.runTimeoutSeconds,
        apiPrefix: config.benchmark.apiPrefix,
        stateDir: config.runtime.stateDir,
      });
    }

    const onAbort = (): void => {
      this.aborted = true;
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let tasksSignalCleanup: (() => void) | undefined;

    try {
      // Prefix probe (read-only list) with fallback candidates.
      let probe;
      try {
        probe = await benchmark.probePrefix(signal);
      } catch (e) {
        if (e instanceof AuthError) {
          db.finishRun(runId, "auth_failed");
          return { runId, status: "auth_failed", tasks: [], startedAt: startedAtIso, finishedAt: nowIso(), error: "auth failed", capacityBackoffCount: this.capacityBackoffCount };
        }
        db.finishRun(runId, "failed");
        return { runId, status: "failed", tasks: [], startedAt: startedAtIso, finishedAt: nowIso(), error: e instanceof Error ? e.name : "probe failed", capacityBackoffCount: this.capacityBackoffCount };
      }
      if (!probe.ok) {
        db.finishRun(runId, "prefix_unavailable");
        return {
          runId,
          status: "prefix_unavailable",
          tasks: [],
          startedAt: startedAtIso,
          finishedAt: nowIso(),
          error: "benchmark API prefix unavailable",
          capacityBackoffCount: this.capacityBackoffCount,
        };
      }

      // Initial discovery.
      let list;
      try {
        list = await benchmark.listChallenges(signal);
      } catch (e) {
        if (e instanceof AuthError) {
          db.finishRun(runId, "auth_failed");
          return { runId, status: "auth_failed", tasks: [], startedAt: startedAtIso, finishedAt: nowIso(), error: "auth failed", capacityBackoffCount: this.capacityBackoffCount };
        }
        db.finishRun(runId, "failed");
        return { runId, status: "failed", tasks: [], startedAt: startedAtIso, finishedAt: nowIso(), error: e instanceof Error ? e.name : "list failed", capacityBackoffCount: this.capacityBackoffCount };
      }

      for (const ch of list.challenges) {
        db.upsertChallenge(runId, ch.uniqueCode, ch.rawPublic, ch.flagsTotal, ch.flagsCorrect);
        if (ch.isCompleted) db.updateChallengeStatus(runId, ch.uniqueCode, "COMPLETED");
      }

      const results: ScheduledTaskResult[] = [];
      const taskPromises = new Map<string, Promise<void>>();
      let authFailure: AuthError | undefined;
      // Internal abort controller: combined with the caller's signal; auth failure aborts siblings.
      const abortController = new AbortController();
      const onCallerAbort = (): void => abortController.abort();
      if (signal.aborted) abortController.abort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
      tasksSignalCleanup = (): void => signal.removeEventListener("abort", onCallerAbort);
      const capacityRetries = new Map<string, number>();
      const startAttempts = new Map<string, number>();
      let challengeIndex = 0;
      const allChallenges: NormalizedChallenge[] = list.challenges;
      // Optional single-challenge / filter mode (solve). Restricts work without touching others.
      const filteredChallenges = this.#opts.onlyUniqueCode
        ? allChallenges.filter((c) => c.uniqueCode === this.#opts.onlyUniqueCode)
        : allChallenges;
      if (this.#opts.onlyUniqueCode && filteredChallenges.length === 0) {
        db.finishRun(runId, "failed");
        return {
          runId,
          status: "failed",
          tasks: [],
          startedAt: startedAtIso,
          finishedAt: nowIso(),
          error: "challenge_not_found_in_list",
          capacityBackoffCount: this.capacityBackoffCount,
        };
      }
      const roundsUsed = new Map<string, number>();
      const maxRounds = this.#opts.maxRoundsPerChallenge ?? 1;
      // Skip already-completed ones.
      const pendingQueue: NormalizedChallenge[] = filteredChallenges.filter((c) => !c.isCompleted);
      // In retry mode, remember unfinished challenges so they can be re-tried in later rounds.
      const unfinishedPool: NormalizedChallenge[] = [];
      let lastTaskDoneAt = this.#now();

      const abortSignal = (): AbortSignal => abortController.signal;
      const runStatusForTask = async (challenge: NormalizedChallenge, slotIndex: number): Promise<void> => {
        await this.#runOne(challenge, runDeadline, results, capacityRetries, startAttempts, pendingQueue, abortSignal(), unfinishedPool);
      };

      // Main loop: launch up to concurrency, wait for slots.
      while (!this.aborted) {
        // Exit when no pending queue items and no running tasks.
        if (pendingQueue.length === 0 && taskPromises.size === 0) break;
        if (this.#now() >= runDeadline.deadlineMs - runDeadline.teardownReserveMs) break;

        // Start tasks while slots free.
        while (pendingQueue.length > 0 && taskPromises.size < this.#concurrentLimit && !this.aborted) {
          if (this.#now() >= runDeadline.deadlineMs - runDeadline.teardownReserveMs) break;
          const ch = pendingQueue.shift()!;
          const slotIdx = challengeIndex++;
          const p = runStatusForTask(ch, slotIdx).catch((err: unknown) => {
            if (err instanceof AuthError) {
              authFailure = err;
              this.aborted = true; // stop launching new tasks; existing tasks are aborted via signal below
              abortController.abort();
              return;
            }
            logger.error("task runner threw", { challenge: ch.uniqueCode, error: err instanceof Error ? err.message : String(err) });
          });
          const key = `${ch.uniqueCode}#${slotIdx}`;
          taskPromises.set(key, p);
          p.finally(() => {
            taskPromises.delete(key);
          });
        }

        if (taskPromises.size === 0) break;
        // Wait for any task to complete.
        await Promise.race([...taskPromises.values()]);

        // Retry rounds (solve mode): re-queue challenges that did not complete, until deadline.
        if (this.#opts.retryUnfinished && pendingQueue.length === 0 && taskPromises.size === 0 && unfinishedPool.length > 0 && !this.aborted && !signal.aborted) {
          if (this.#now() >= runDeadline.deadlineMs - runDeadline.teardownReserveMs) break;
          const timeLeft = runDeadline.deadlineMs - runDeadline.teardownReserveMs - this.#now();
          if (timeLeft < 15_000) break;
          // A short gap lets platform-side state settle; clamp to remaining time.
          const configuredGap = this.#opts.roundGapMs;
          const gapMs = typeof configuredGap === "number" && Number.isFinite(configuredGap) ? Math.max(0, configuredGap) : 5000;
          await this.#sleep(Math.min(gapMs, Math.max(0, timeLeft - 1000)));
          if (this.aborted || signal.aborted) break;
          for (const ch of unfinishedPool.splice(0, unfinishedPool.length)) {
            const used = roundsUsed.get(ch.uniqueCode) ?? 0;
            if (used >= maxRounds) continue;
            roundsUsed.set(ch.uniqueCode, used + 1);
            db.updateChallengeStatus(runId, ch.uniqueCode, "DISCOVERED");
            pendingQueue.push(ch);
          }
          if (pendingQueue.length === 0) break;
        }
      }

      // Deadline reached with tasks still in flight: abort them (their per-task timers are set
      // to the same budget deadline, but the loop may exit first) and drain before writing results.
      const deadlineHitWithRunning = !authFailure && taskPromises.size > 0;
      if (deadlineHitWithRunning) {
        abortController.abort();
        await Promise.allSettled([...taskPromises.values()]);
      }

      if (authFailure) {
        await Promise.allSettled([...taskPromises.values()]);
        db.finishRun(runId, "auth_failed");
        return {
          runId,
          status: "auth_failed",
          tasks: results,
          startedAt: startedAtIso,
          finishedAt: nowIso(),
          error: "auth failed",
          capacityBackoffCount: this.capacityBackoffCount,
        };
      }

      if (this.aborted || signal.aborted) {
        // Drain running tasks briefly; runner checks signals internally.
        await Promise.allSettled([...taskPromises.values()]);
        db.finishRun(runId, "aborted");
        return {
          runId,
          status: "aborted",
          tasks: results,
          startedAt: startedAtIso,
          finishedAt: nowIso(),
          capacityBackoffCount: this.capacityBackoffCount,
        };
      }

      const timedOut = this.#now() >= runDeadline.deadlineMs - runDeadline.teardownReserveMs;
      const status = timedOut ? "timeout" : "completed";
      db.finishRun(runId, status);
      return {
        runId,
        status,
        tasks: results,
        startedAt: startedAtIso,
        finishedAt: nowIso(),
        ...(timedOut
          ? {
              error:
                pendingQueue.length > 0
                  ? "run deadline reached with pending tasks"
                  : "run deadline reached while a task was still running",
            }
          : {}),
        capacityBackoffCount: this.capacityBackoffCount,
      };
    } finally {
      signal.removeEventListener("abort", onAbort);
      tasksSignalCleanup?.();
    }
  }

  async #runOne(
    challenge: NormalizedChallenge,
    runDeadline: RunDeadline,
    results: ScheduledTaskResult[],
    capacityRetries: Map<string, number>,
    startAttempts: Map<string, number>,
    pendingQueue: NormalizedChallenge[],
    signal: AbortSignal,
    unfinishedPool?: NormalizedChallenge[],
  ): Promise<void> {
    const { config, db, logger, benchmark, runId } = this.#deps;
    const code = challenge.uniqueCode;
    this.#activeCount += 1;
    const attempt = (startAttempts.get(code) ?? 0) + 1;
    startAttempts.set(code, attempt);

    let workspace: WorkspaceLayout | undefined;
    let claimed = false;
    let containerStarted = false;
    try {
      // Atomic slot claim. Only one scheduler instance may own the challenge.
      db.upsertChallenge(runId, code, challenge.rawPublic, challenge.flagsTotal, challenge.flagsCorrect);
      if (!db.claimChallengeForStart(runId, code)) {
        logger.info("challenge already starting/active; skipping duplicate claim", { challenge: code });
        results.push({ uniqueCode: code, status: "skipped", flagsAccepted: 0, flagsSubmitted: 0, summary: "already claimed" });
        return;
      }
      claimed = true;

      // External driver (Python SDK) may have already started the container and passed addresses.
      // In that case skip the platform start call and never close (the driver closes).
      let start: { uniqueCode: string; addresses: string[]; containerStatus: string | null; raw: Record<string, unknown>; needsInspection: boolean };
      const externalAddresses = this.#opts.prestartedAddresses;
      if (externalAddresses && externalAddresses.length > 0) {
        logger.info("using externally started challenge container", { challenge: code, addressCount: externalAddresses.length });
        start = { uniqueCode: code, addresses: [...externalAddresses], containerStatus: "running", raw: {}, needsInspection: false };
        startAttempts.set(code, attempt);
      } else {
      try {
        start = await benchmark.startChallenge(code, signal);
      } catch (e) {
        if (e instanceof CapacityUnavailable || isPlatformCapacityError(e)) {
          this.capacityBackoffCount += 1;
          this.lowerConcurrency();
          const retries = (capacityRetries.get(code) ?? 0) + 1;
          capacityRetries.set(code, retries);
          const maxRetries = this.#opts.maxCapacityRetries ?? 4;
          logger.warn("challenge start capacity unavailable", { challenge: code, retries });
          if (retries <= maxRetries && !this.aborted) {
            db.updateChallengeStatus(runId, code, "CAPACITY_WAIT");
            // Backoff: exponential with jitter, capped.
            const base = this.#opts.capacityBaseBackoffMs ?? 250;
            const delay = Math.min(base * 2 ** (retries - 1), 30_000);
            await this.#sleep(delay);
            // Re-enqueue for next slot; no result pushed yet.
            db.updateChallengeStatus(runId, code, "FAILED_RETRYABLE");
            pendingQueue.push(challenge);
            return;
          }
          db.updateChallengeStatus(runId, code, "FAILED_RETRYABLE", { error: "capacity_unavailable" });
          results.push({ uniqueCode: code, status: "capacity", flagsAccepted: 0, flagsSubmitted: 0, summary: "capacity unavailable", error: "CapacityUnavailable" });
          return;
        }
        if (e instanceof AuthError) {
          db.updateChallengeStatus(runId, code, "FAILED_TERMINAL", { error: "auth_failed" });
          results.push({ uniqueCode: code, status: "failed", flagsAccepted: 0, flagsSubmitted: 0, summary: "auth failed", error: "AuthError" });
          throw e; // fail-fast run
        }
        if (e instanceof ContractError || e instanceof TransientError || e instanceof PrefixUnavailable) {
          const attempts = startAttempts.get(code) ?? 1;
          if (attempts < (this.#opts.maxStartAttempts ?? 2) && !this.aborted) {
            db.updateChallengeStatus(runId, code, "FAILED_RETRYABLE", { error: e.name });
            pendingQueue.push(challenge);
            return;
          }
          db.updateChallengeStatus(runId, code, "FAILED_TERMINAL", { error: e.name });
          results.push({ uniqueCode: code, status: "failed", flagsAccepted: 0, flagsSubmitted: 0, summary: e.name, error: e.name });
          return;
        }
        throw e;
      }
      }

      const internalId = safeIdFrom(code);
      const challengeId = internalId;
      // Stable per-challenge workspace (across runs/rounds): artifacts produced in an earlier
      // round remain visible to the next round's commander. Tool UID owns it; root-owned state
      // dirs (sessions/logs/handoff) are separate.
      workspace = stableWorkspaceLayout(config, challengeId);
      for (const dir of [workspace.root, workspace.scratch, workspace.artifacts, workspace.home, workspace.tmp, workspace.logs, join(config.runtime.stateDir, "sessions")]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      // Make the workspace reachable and writable for the per-task tool UID.
      // - Ancestors (workspaceDir, challenges/ dir, state/logs/ and state/logs/challenges/ dirs)
      //   need traverse permission so the dropped UID can fchdir()/resolve workspace paths; they
      //   stay root-owned (0711: traverse only).
      // - The per-challenge root and its writable subdirs are chowned to the tool UID (0750).
      // - The exec output logs dir stays ROOT-owned 0750: arona-exec runs as the supervisor euid
      //   (root) and requires outputDir to be owned by its euid and not group/world writable
      //   (crates/arona-exec protocol.rs resolve_fs). It must also stay unreadable/writable by
      //   the tool UID so it cannot tamper with saved stdout/stderr artifacts.
      const uid = config.isolation.toolUid;
      const gid = config.isolation.toolGid;
      const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
      try {
        // Always ensure workspace ancestors are traversable (even when running as dev user for
        // local tests). The state/logs tree is supervisor/root-only and is NOT touched here
        // (state/logs stays 0700; only the workspace tree needs 0711 traverse).
        const challengesDir = join(config.runtime.workspaceDir, CHALLENGES_DIR_NAME);
        for (const d of [config.runtime.workspaceDir, challengesDir]) {
          try { chmodSync(d, 0o711); } catch { /* best effort */ }
        }
        if (isRoot) {
          for (const dir of [workspace.root, workspace.scratch, workspace.artifacts, workspace.home, workspace.tmp]) {
            chownSync(dir, uid, gid);
            chmodSync(dir, 0o750);
          }
          try { chmodSync(workspace.root, 0o750); } catch { /* best effort */ }
          // Root-owned, not group/world writable, owned by root (arona-exec euid).
          try {
            chownSync(workspace.logs, 0, 0);
            chmodSync(workspace.logs, 0o750);
          } catch { /* best effort */ }
        } else {
          for (const dir of [workspace.root, workspace.scratch, workspace.artifacts, workspace.home, workspace.tmp]) {
            chmodSync(dir, 0o750);
          }
          try { chmodSync(workspace.logs, 0o750); } catch { /* best effort */ }
        }
      } catch (e) {
        logger.warn("workspace permission setup failed", { challenge: code, error: e instanceof Error ? e.message : String(e) });
      }

      db.updateChallengeStatus(runId, code, "ACTIVE", { addresses: start.addresses });
      containerStarted = true;

      const pendingCount = 1 + pendingQueue.length;
      const budget: TaskBudget = allocateTaskBudget(runDeadline, this.#now(), pendingCount, {
        maxTaskSeconds: this.#opts.taskMaxSeconds ?? Math.min(config.runtime.runTimeoutSeconds, 1800),
      });
      const ctx: ChallengeContext = {
        runId,
        challengeId,
        challenge: {
          ...challenge,
          addresses: start.addresses,
          containerStatus: start.containerStatus ?? challenge.containerStatus,
          ...(start.needsInspection ? { addressNeedsInspection: true } : {}),
        },
        workspace,
        sessionDir: join(config.runtime.stateDir, "sessions", challengeId),
        deadlineMs: budget.deadlineMs,
        toolUid: config.isolation.toolUid,
        toolGid: config.isolation.toolGid,
      };
      mkdirSync(ctx.sessionDir, { recursive: true, mode: 0o700 });

      const taskAbort = new AbortController();
      const abortedFromRun = (): void => {
        taskAbort.abort();
      };
      signal.addEventListener("abort", abortedFromRun, { once: true });
      const deadlineTimer = setTimeout(() => taskAbort.abort(), Math.max(0, budget.deadlineMs - this.#now()));
      deadlineTimer.unref?.();

      let outcome: CommanderOutcome;
      try {
        outcome = await this.#deps.commander.runChallenge(ctx, taskAbort.signal);
      } catch (e) {
        outcome = {
          status: e instanceof Error && e.name === "AbortError" ? "aborted" : "failed",
          flagsAccepted: 0,
          flagsSubmitted: 0,
          summary: "commander failed",
          evidenceIds: [],
          error: e instanceof Error ? e.message : String(e),
        };
      } finally {
        clearTimeout(deadlineTimer);
        signal.removeEventListener("abort", abortedFromRun);
      }

      // Derive final state from runner outcome.
      let finalStatus = outcome.status;
      // Defense in depth: never mark COMPLETED while a known flags_total is unmet (unless the
      // platform already reported completion for this challenge).
      const knownTotal = (() => {
        const t = typeof challenge.flagsTotal === "number" && challenge.flagsTotal > 0 ? challenge.flagsTotal : null;
        if (t !== null) return t;
        try {
          const row = db.getChallenge(runId, code);
          return row && typeof row.flags_total === "number" && row.flags_total > 0 ? row.flags_total : null;
        } catch {
          return null;
        }
      })();
      if (finalStatus === "completed" && knownTotal !== null && outcome.flagsAccepted < knownTotal && challenge.isCompleted !== true) {
        finalStatus = "partial";
      }
      if (finalStatus === "failed" && outcome.error === "AuthError") {
        db.updateChallengeStatus(runId, code, "FAILED_TERMINAL", { error: outcome.error });
        results.push({ uniqueCode: code, status: "failed", flagsAccepted: 0, flagsSubmitted: outcome.flagsSubmitted, summary: outcome.summary, error: outcome.error });
        throw new AuthError(401);
      } else if (finalStatus === "completed") {
        db.updateChallengeStatus(runId, code, "COMPLETED");
        results.push({ uniqueCode: code, status: "completed", flagsAccepted: outcome.flagsAccepted, flagsSubmitted: outcome.flagsSubmitted, summary: outcome.summary });
      } else if (finalStatus === "partial") {
        db.updateChallengeStatus(runId, code, "PARTIAL", { error: outcome.error ?? "INCOMPLETE_FLAGS" });
        results.push({ uniqueCode: code, status: "partial", flagsAccepted: outcome.flagsAccepted, flagsSubmitted: outcome.flagsSubmitted, summary: outcome.summary, error: outcome.error ?? "INCOMPLETE_FLAGS" });
      } else if (finalStatus === "budget_exhausted" || finalStatus === "aborted") {
        db.updateChallengeStatus(runId, code, "BUDGET_EXHAUSTED", { error: outcome.error ?? null });
        results.push({ uniqueCode: code, status: finalStatus === "budget_exhausted" ? "budget_exhausted" : "aborted", flagsAccepted: outcome.flagsAccepted, flagsSubmitted: outcome.flagsSubmitted, summary: outcome.summary, error: outcome.error });
      } else {
        db.updateChallengeStatus(runId, code, "FAILED_TERMINAL", { error: outcome.error ?? null });
        results.push({ uniqueCode: code, status: "failed", flagsAccepted: outcome.flagsAccepted, flagsSubmitted: outcome.flagsSubmitted, summary: outcome.summary, error: outcome.error });
      }
      // Track unfinished challenges for retry rounds when the run is in retry mode.
      // Partial progress (some flags accepted, total not yet reached) must also be retried.
      if (finalStatus !== "completed" && finalStatus !== "capacity" && unfinishedPool && !this.aborted) {
        unfinishedPool.push(challenge);
      }
    } finally {
      // Only close challenges whose container this claim actually started: a skipped duplicate claim
      // must never close another scheduler instance's LIVE challenge, and a start that failed
      // (capacity/auth/contract) never produced a container to release.
      const externalOwned = Boolean(this.#opts.prestartedAddresses && this.#opts.prestartedAddresses.length > 0);
      if (containerStarted && !externalOwned) {
        db.updateChallengeStatus(runId, code, "CLOSING");
        const closeRes = await benchmark.closeChallenge(code, undefined).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        if (closeRes.ok) {
          db.updateChallengeStatus(runId, code, "CLOSED", { closedAt: nowIso() });
        } else {
          db.updateChallengeStatus(runId, code, "CLOSED", { closedAt: nowIso(), error: `close_failed:${closeRes.error ?? "unknown"}`.slice(0, 200) });
          logger.warn("challenge close failed", { challenge: code, error: closeRes.error });
        }
      }
      if (claimed) {
        try {
          await this.#deps.commander.cleanup(this.#getChallengeId(code));
        } catch (e) {
          logger.warn("commander cleanup failed", { challenge: code, error: e instanceof Error ? e.message : String(e) });
        }
      }
      this.#activeCount -= 1;
    }
  }

  #getChallengeId(uniqueCode: string): string {
    return safeIdFrom(uniqueCode);
  }
}

export { safeIdFrom };
