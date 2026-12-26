/**
 * Storage quota + artifact registry (docs/CONTRACTS.md §6).
 *
 * Tracks registered artifacts in the SQLite `artifacts` table and enforces per-task / total
 * byte quotas. `gc()` removes oldest non-retained/transient artifacts and untracked scratch/tmp
 * files while never touching files referenced by evidence rows.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { AronaServices, StorageManager } from "../contracts.js";
import { sha256Hex, type ArtifactRow, type EvidenceRow } from "./db.js";
import { CHALLENGES_DIR_NAME, stableChallengeLogsRoot, stableChallengeWorkspaceRoot } from "./layout.js";

export type QuotaScope = "per_task" | "total";

export class QuotaError extends Error {
  readonly challengeId: string;
  readonly requestedBytes: number;
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly scope: QuotaScope;

  constructor(
    challengeId: string,
    requestedBytes: number,
    usedBytes: number,
    limitBytes: number,
    scope: QuotaScope,
    message?: string,
  ) {
    super(
      message ??
        `storage quota exceeded (${scope}): requested=${requestedBytes} used=${usedBytes} limit=${limitBytes}`,
    );
    this.name = "QuotaError";
    this.challengeId = challengeId;
    this.requestedBytes = requestedBytes;
    this.usedBytes = usedBytes;
    this.limitBytes = limitBytes;
    this.scope = scope;
  }
}

export interface StorageManagerDeps {
  services: AronaServices;
  /** Injectable clock (epoch ms) for deterministic ordering in tests. */
  now?: () => number;
}

const GC_ARTIFACT_KINDS = new Set(["transient", "big"]);

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function listFilesRecursive(dir: string, out: string[], depth = 0): void {
  if (depth > 16) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) listFilesRecursive(full, out, depth + 1);
    else if (ent.isFile()) out.push(full);
  }
}

export function createStorageManager(deps: StorageManagerDeps): StorageManager {
  const { services } = deps;
  const { config, db } = services;
  const perTaskLimitBytes = Math.floor(config.runtime.perTaskStorageMb * 1024 * 1024);
  const totalLimitBytes = Math.floor(config.runtime.totalStorageMb * 1024 * 1024);
  const now = deps.now ?? (() => Date.now());
  const ts = (): string => new Date(now()).toISOString();

  // Stable per-challenge layout (shared with the scheduler); keyed by challengeId, not runId,
  // so artifacts/handoffs persist across retry rounds in new processes.
  const challengeWorkspaceRoot = (challengeId: string): string => stableChallengeWorkspaceRoot(config, challengeId);
  const challengeLogsRoot = (challengeId: string): string => stableChallengeLogsRoot(config, challengeId);

  const allowedRoots = (challengeId: string): string[] => {
    const roots: string[] = [];
    const ws = challengeWorkspaceRoot(challengeId);
    const logs = challengeLogsRoot(challengeId);
    roots.push(safeRealpath(ws) ?? resolve(ws));
    const logsReal = safeRealpath(logs) ?? resolve(logs);
    if (!roots.includes(logsReal)) roots.push(logsReal);
    return roots;
  };

  /**
   * Resolve a workspace-relative path (or an absolute path inside the challenge workspace/logs
   * dir) to a real file path. Returns undefined for missing/outside/non-regular paths.
   */
  const resolvePath = (
    challengeId: string,
    pathArg: string,
  ): { real: string; roots: string[]; workspaceRoot: string } | undefined => {
    if (typeof pathArg !== "string" || pathArg.length === 0 || pathArg.includes("\0")) return undefined;
    const wsRaw = resolve(challengeWorkspaceRoot(challengeId));
    const roots = allowedRoots(challengeId);
    const workspaceRoot = roots[0] ?? wsRaw;
    const candidate = isAbsolute(pathArg) ? normalize(pathArg) : resolve(wsRaw, pathArg);
    // For relative paths with `..` we still allow resolution only if the result stays in roots.
    const real = safeRealpath(candidate);
    if (!real) return undefined;
    if (!roots.some((root) => isInside(root, real))) return undefined;
    return { real, roots, workspaceRoot };
  };

  const usedBytes = (challengeId: string): number => {
    const row = db
      .prepare("SELECT COALESCE(SUM(size), 0) AS s FROM artifacts WHERE challenge_id = ?")
      .get(challengeId) as unknown as { s: number } | undefined;
    return Number(row?.s ?? 0);
  };

  const totalUsedBytes = (): number => {
    const row = db.prepare("SELECT COALESCE(SUM(size), 0) AS s FROM artifacts").get() as unknown as
      | { s: number }
      | undefined;
    return Number(row?.s ?? 0);
  };

  const gc = (): number => {
    let freed = 0;
    const evidenceRows = db.prepare("SELECT * FROM evidence").all() as unknown as EvidenceRow[];
    const protectedSha = new Set<string>();
    const protectedPaths = new Set<string>();
    for (const ev of evidenceRows) {
      if (ev.sha256) protectedSha.add(ev.sha256);
      if (ev.path) {
        if (isAbsolute(ev.path)) protectedPaths.add(normalize(ev.path));
        else {
          const ws = safeRealpath(challengeWorkspaceRoot(ev.challenge_id)) ?? resolve(challengeWorkspaceRoot(ev.challenge_id));
          protectedPaths.add(resolve(ws, ev.path));
        }
      }
    }

    const artifactRows = db
      .prepare(
        `SELECT * FROM artifacts WHERE retained = 0 OR kind IN ('transient', 'big')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as ArtifactRow[];

    const trackedPaths = new Set<string>();
    const allArtifactPaths = db.prepare("SELECT path FROM artifacts").all() as unknown as Array<{ path: string }>;
    for (const r of allArtifactPaths) {
      trackedPaths.add(normalize(r.path));
      const real = safeRealpath(r.path);
      if (real) trackedPaths.add(real);
    }

    for (const row of artifactRows) {
      if (row.sha256 && protectedSha.has(row.sha256)) continue;
      const real = safeRealpath(row.path);
      if (real && protectedPaths.has(real)) continue;
      if (real && (row.path.startsWith(resolve(config.runtime.workspaceDir)) || row.path.startsWith(resolve(config.runtime.stateDir, "logs")))) {
        // Only delete files inside supervisor-owned workspace/logs trees.
        try {
          const st = statSync(real);
          if (st.isFile()) {
            unlinkSync(real);
            freed += st.size;
          }
        } catch {
          /* best effort */
        }
      }
      db.prepare("DELETE FROM artifacts WHERE id = ?").run(row.id);
      if (!trackedPaths.has(normalize(row.path))) trackedPaths.add(normalize(row.path));
    }

    // Also sweep untracked files in each challenge workspace's scratch/ and tmp/ directories.
    // Stable layout: ARONA_WORKSPACE_DIR/challenges/<challengeId>. Legacy per-run dirs are not
    // swept here (old runs are isolated and cleaned by the operator).
    const challengesDir = join(config.runtime.workspaceDir, CHALLENGES_DIR_NAME);
    let challengeDirs: string[] = [];
    try {
      challengeDirs = readdirSync(challengesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      challengeDirs = [];
    }
    const untracked: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const chId of challengeDirs) {
      const wsRoot = resolve(challengeWorkspaceRoot(chId));
      for (const sub of ["scratch", "tmp"]) {
        const dir = join(wsRoot, sub);
        const files: string[] = [];
        listFilesRecursive(dir, files);
        for (const f of files) {
          const norm = normalize(f);
          if (trackedPaths.has(norm) || trackedPaths.has(safeRealpath(norm) ?? "")) continue;
          if (protectedPaths.has(norm)) continue;
          // Supervisor-owned handoff area (root-only) is never swept by GC.
          if (norm.includes("/.arona-supervisor/") || norm.endsWith("/.arona-supervisor")) continue;
          try {
            const st = lstatSync(f);
            if (!st.isFile()) continue;
            untracked.push({ path: norm, size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            /* raced */
          }
        }
      }
    }
    untracked.sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const f of untracked) {
      try {
        unlinkSync(f.path);
        freed += f.size;
      } catch {
        /* best effort */
      }
    }
    return freed;
  };

  const reserve = (challengeId: string, requestedBytes: number): void => {
    if (!Number.isFinite(requestedBytes) || requestedBytes < 0) {
      throw new QuotaError(challengeId, requestedBytes, usedBytes(challengeId), perTaskLimitBytes, "per_task", "invalid requested bytes");
    }
    const requested = Math.ceil(requestedBytes);
    if (requested === 0) return;

    let used = usedBytes(challengeId);
    if (used + requested > perTaskLimitBytes) {
      gc();
      used = usedBytes(challengeId);
      if (used + requested > perTaskLimitBytes) {
        throw new QuotaError(challengeId, requested, used, perTaskLimitBytes, "per_task");
      }
    }
    let total = totalUsedBytes();
    if (total + requested > totalLimitBytes) {
      gc();
      total = totalUsedBytes();
      if (total + requested > totalLimitBytes) {
        throw new QuotaError(challengeId, requested, total, totalLimitBytes, "total");
      }
    }
  };

  const registerArtifact = (
    challengeId: string,
    relativePath: string,
    kind?: string,
  ): { size: number; sha256: string; path: string } | null => {
    const resolved = resolvePath(challengeId, relativePath);
    if (!resolved) return null;
    let st;
    try {
      st = statSync(resolved.real);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    let sha: string;
    try {
      sha = sha256File(resolved.real);
    } catch {
      return null;
    }
    const artifactKind = kind && kind.length > 0 ? kind : "artifact";
    const id = `art-${sha256Hex(`${challengeId}\u0000${resolved.real}`).slice(0, 24)}`;
    db.prepare(
      `INSERT OR REPLACE INTO artifacts (id, challenge_id, path, size, sha256, kind, created_at, retained)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(id, challengeId, resolved.real, st.size, sha, artifactKind, ts());

    // Return a workspace-relative path when inside the workspace; absolute for root-only logs.
    const wsRoot = resolved.workspaceRoot;
    const rel = relative(wsRoot, resolved.real);
    const visiblePath = isInside(wsRoot, resolved.real) ? rel.split(/[\\/]/).join("/") : resolved.real;
    return { size: st.size, sha256: sha, path: visiblePath };
  };

  return {
    perTaskLimitBytes,
    totalLimitBytes,
    reserve,
    registerArtifact,
    usedBytes,
    totalUsedBytes,
    gc,
  };
}

/** Exported for tests/tools that need to know whether a path lives inside a root. */
export function isPathInside(baseDir: string, candidate: string): boolean {
  const base = safeRealpath(baseDir) ?? resolve(baseDir);
  const cand = safeRealpath(candidate) ?? resolve(candidate);
  return isInside(base, cand);
}

/** Convenience guard: true when a file exists and is a regular file. */
export function isRegularFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
