/**
 * Budget allocation for runs and tasks.
 * All limits are deliberately conservative and computed from the remaining wall clock.
 */

export interface RunBudgetInput {
  runTimeoutSeconds: number;
  /** Epoch ms when run started. */
  startedAtMs: number;
  /** Number of tasks pending at allocation time (current active + waiting). */
  pendingTasks: number;
  /** Wall-clock seconds reserved for teardown/cleanup at the end of the run. */
  teardownReserveSeconds?: number;
}

export interface TaskBudget {
  /** Absolute deadline epoch ms for the task (never beyond run deadline). */
  deadlineMs: number;
  /** Time budget granted in seconds. */
  grantedSeconds: number;
  /** Suggested max turns (lower for short budgets). */
  maxTurns: number;
  /** Suggested hard token budget (input+output) per commander. */
  maxTokens: number;
}

export interface RunDeadline {
  startedAtMs: number;
  deadlineMs: number;
  teardownReserveMs: number;
}

export function computeRunDeadline(nowMs: number, runTimeoutSeconds: number, teardownReserveSeconds = 30): RunDeadline {
  const timeoutMs = Math.max(1, runTimeoutSeconds) * 1000;
  const reserveMs = Math.min(Math.max(0, teardownReserveSeconds) * 1000, Math.floor(timeoutMs * 0.2));
  return { startedAtMs: nowMs, deadlineMs: nowMs + timeoutMs, teardownReserveMs: reserveMs };
}

/**
 * Dynamic per-task budget: remaining useful time divided by remaining tasks,
 * always reserving teardown and never exceeding the run deadline.
 * If `nowMs` is already past the useful deadline, deadline is `nowMs`.
 */
export function allocateTaskBudget(runDeadline: RunDeadline, nowMs: number, pendingTasks: number, opts: { minTaskSeconds?: number; maxTaskSeconds?: number } = {}): TaskBudget {
  const minTaskSeconds = opts.minTaskSeconds ?? 15;
  const maxTaskSeconds = opts.maxTaskSeconds ?? 1800;
  const usefulEnd = runDeadline.deadlineMs - runDeadline.teardownReserveMs;
  const remainingMs = Math.max(0, usefulEnd - nowMs);
  const tasks = Math.max(1, pendingTasks);
  // Keep a small finishing reserve per task (10%) so summary/close can happen.
  let shareMs = Math.floor(remainingMs / tasks);
  let grantedMs = Math.floor(shareMs * 0.9);
  const minMs = minTaskSeconds * 1000;
  const maxMs = maxTaskSeconds * 1000;
  if (remainingMs <= 0) {
    grantedMs = 0;
  } else if (grantedMs < minMs) {
    grantedMs = Math.min(minMs, remainingMs);
  } else if (grantedMs > maxMs) {
    grantedMs = maxMs;
  }
  const deadlineMs = Math.min(nowMs + grantedMs, runDeadline.deadlineMs);
  const grantedSeconds = Math.max(0, Math.floor((deadlineMs - nowMs) / 1000));
  return {
    deadlineMs,
    grantedSeconds,
    maxTurns: estimateMaxTurns(grantedSeconds),
    maxTokens: estimateMaxTokens(grantedSeconds),
  };
}

function estimateMaxTurns(grantedSeconds: number): number {
  // 1 turn ≈ 20–60s with tool calls; allow headroom while keeping a hard stop.
  return Math.max(4, Math.min(60, Math.floor(grantedSeconds / 25) + 4));
}

function estimateMaxTokens(grantedSeconds: number): number {
  // Conservative 120k tokens per turn-ish upper envelope, capped at 8M per commander.
  return Math.max(200_000, Math.min(8_000_000, grantedSeconds * 4_000));
}

export interface BudgetTracker {
  /** True when deadline is reached or aborted. */
  remainingMs(nowMs: number): number;
  isExpired(nowMs: number): boolean;
  canStartNewTask(nowMs: number): boolean;
}

export function makeTracker(deadlineMs: number): BudgetTracker {
  return {
    remainingMs: (nowMs: number) => Math.max(0, deadlineMs - nowMs),
    isExpired: (nowMs: number) => nowMs >= deadlineMs,
    canStartNewTask: (nowMs: number) => nowMs < deadlineMs,
  };
}

/** Simple token/turn budget holder for an agent session. */
export class SessionBudget {
  readonly maxTurns: number;
  readonly maxTokens: number;
  turns = 0;
  tokensIn = 0;
  tokensOut = 0;
  readonly hardMaxTurns: number;

  constructor(opts: { maxTurns: number; maxTokens: number }) {
    this.maxTurns = opts.maxTurns;
    this.maxTokens = opts.maxTokens;
    this.hardMaxTurns = Math.ceil(opts.maxTurns * 1.25) + 1;
  }

  addTurn(): void {
    this.turns += 1;
  }

  addUsage(input: number, output: number): void {
    this.tokensIn += Math.max(0, input);
    this.tokensOut += Math.max(0, output);
  }

  get totalTokens(): number {
    return this.tokensIn + this.tokensOut;
  }

  /** Soft threshold crossing: commander should tighten its plan. */
  isSoftExceeded(): boolean {
    return this.turns >= this.maxTurns || this.totalTokens >= this.maxTokens;
  }

  /** Hard threshold: supervisor should abort. */
  isHardExceeded(): boolean {
    return this.turns >= this.hardMaxTurns || this.totalTokens >= this.maxTokens * 1.5;
  }
}
