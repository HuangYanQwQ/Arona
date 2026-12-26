/**
 * Stable per-challenge storage layout shared by the scheduler, storage manager and commander.
 *
 * Workspaces are keyed by the stable internal challenge id (never the untrusted unique_code),
 * NOT by runId, so a retry round in a new process/container sees the previous round's
 * artifacts (plan, notes, extracted files). Sessions, evidence, submissions, logs and the
 * cross-round handoff live under root-only state directories, outside the tool-UID-owned
 * workspace, so the unprivileged tool UID can never tamper with them or plant symlinks that a
 * root supervisor write would follow.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceLayout } from "../contracts.js";
import type { AronaConfig } from "../config.js";

/** Subdirectory under ARONA_WORKSPACE_DIR holding stable per-challenge workspaces. */
export const CHALLENGES_DIR_NAME = "challenges";
/** Subdirectory under ARONA_STATE_DIR/logs holding stable per-challenge exec logs. */
export const LOGS_DIR_NAME = "challenges";
/** Subdirectory under ARONA_STATE_DIR holding root-only per-challenge handoffs. */
export const HANDOFFS_DIR_NAME = "handoffs";

export function stableChallengeWorkspaceRoot(config: AronaConfig, challengeId: string): string {
  return join(config.runtime.workspaceDir, CHALLENGES_DIR_NAME, challengeId);
}

export function stableChallengeLogsRoot(config: AronaConfig, challengeId: string): string {
  return join(config.runtime.stateDir, "logs", LOGS_DIR_NAME, challengeId);
}

export function stableWorkspaceLayout(config: AronaConfig, challengeId: string): WorkspaceLayout {
  const root = stableChallengeWorkspaceRoot(config, challengeId);
  return {
    root,
    scratch: join(root, "scratch"),
    artifacts: join(root, "artifacts"),
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    logs: stableChallengeLogsRoot(config, challengeId),
  };
}

/** Root-only directory for supervisor handoffs (under ARONA_STATE_DIR, never in the workspace). */
export function handoffDir(config: AronaConfig, challengeId: string): string {
  return join(config.runtime.stateDir, HANDOFFS_DIR_NAME, challengeId);
}

export function handoffFilePath(config: AronaConfig, challengeId: string): string {
  return join(handoffDir(config, challengeId), "handoff.json");
}

export interface ChallengeHandoff {
  /** Contract outcome status of the round (completed / partial / budget_exhausted / failed / aborted). */
  outcome: string;
  flagsAccepted: number;
  flagsSubmitted: number;
  flagsTotal: number | null;
  flagsRemaining: number | null;
  recoveryAttempts?: number;
  summary: string;
  evidenceCount: number;
  finishedAt: string;
  /** Number of rounds that wrote a handoff for this challenge (1-based). */
  round?: number;
}

/** Safety check: none of the path components from baseDir down to the leaf may be a symlink. */
function noSymlinkComponents(baseDir: string, leafPath: string): boolean {
  let cursor = baseDir;
  const parts = leafPath.slice(baseDir.length).split("/").filter((p) => p.length > 0);
  for (const part of parts) {
    cursor = join(cursor, part);
    try {
      if (lstatSync(cursor).isSymbolicLink()) return false;
    } catch {
      // Not existing yet is fine (will be created as a real dir/file).
    }
  }
  return true;
}

/**
 * Read the most recent supervisor handoff for a challenge (undefined when absent/malformed).
 * The file is plain JSON written by the supervisor; callers treat its `summary` as untrusted data.
 */
export function readChallengeHandoff(config: AronaConfig, challengeId: string): ChallengeHandoff | undefined {
  const path = handoffFilePath(config, challengeId);
  try {
    if (!existsSync(path)) return undefined;
    if (!noSymlinkComponents(config.runtime.stateDir, path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const r = parsed as Record<string, unknown>;
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
      outcome: typeof r["outcome"] === "string" ? r["outcome"] : "unknown",
      flagsAccepted: num(r["flagsAccepted"]),
      flagsSubmitted: num(r["flagsSubmitted"]),
      flagsTotal: numOrNull(r["flagsTotal"]),
      flagsRemaining: numOrNull(r["flagsRemaining"]),
      ...(typeof r["recoveryAttempts"] === "number" ? { recoveryAttempts: r["recoveryAttempts"] } : {}),
      summary: typeof r["summary"] === "string" ? r["summary"] : "",
      evidenceCount: num(r["evidenceCount"]),
      finishedAt: typeof r["finishedAt"] === "string" ? r["finishedAt"] : "",
      ...(typeof r["round"] === "number" ? { round: r["round"] } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Persist the supervisor handoff under ARONA_STATE_DIR/handoffs/<challengeId>/ (root-only 0600).
 * Refuses to write through symlinks; increments the round counter when a previous handoff exists.
 */
export function writeChallengeHandoff(
  config: AronaConfig,
  challengeId: string,
  handoff: Omit<ChallengeHandoff, "round">,
): ChallengeHandoff | undefined {
  try {
    const handoffsParent = join(config.runtime.stateDir, HANDOFFS_DIR_NAME);
    const dir = handoffDir(config, challengeId);
    const path = handoffFilePath(config, challengeId);
    // Refuse if a symlink sits at the handoffs parent, the challenge dir, or the leaf file.
    for (const candidate of [handoffsParent, dir, path]) {
      try {
        if (lstatSync(candidate).isSymbolicLink()) return undefined;
      } catch {
        /* absent is expected before creation */
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(handoffsParent, 0o700);
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    if (!noSymlinkComponents(config.runtime.stateDir, path)) return undefined;
    const prev = readChallengeHandoff(config, challengeId);
    const record: ChallengeHandoff = { ...handoff, round: (prev?.round ?? 0) + 1 };
    writeFileSync(path, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
    return record;
  } catch {
    return undefined;
  }
}
