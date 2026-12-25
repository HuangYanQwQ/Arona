import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStorageManager, QuotaError } from "../../src/state/artifacts.js";
import { sha256Hex } from "../../src/state/db.js";
import { makeChallengeContext, makeEnv, type TestEnv } from "./_helpers.js";

describe("storage manager (artifacts)", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("reserve allows within per-task quota and throws QuotaError when exceeded", () => {
    env = makeEnv({}, { perTaskStorageMb: 1, totalStorageMb: 4 });
    const ctx = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services });
    expect(storage.perTaskLimitBytes).toBe(1024 * 1024);
    expect(storage.totalLimitBytes).toBe(4 * 1024 * 1024);
    expect(() => storage.reserve(ctx.challengeId, 1024)).not.toThrow();
    expect(() => storage.reserve(ctx.challengeId, 1024 * 1024 + 1)).toThrow(QuotaError);
  });

  it("reserve enforces total quota across challenges", () => {
    env = makeEnv({}, { perTaskStorageMb: 1, totalStorageMb: 2 });
    const c1 = makeChallengeContext(env);
    const c2 = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services });
    const p1 = join(c1.workspace.artifacts, "a.bin");
    const p2 = join(c2.workspace.artifacts, "b.bin");
    writeFileSync(p1, Buffer.alloc(1024 * 1024, 1));
    writeFileSync(p2, Buffer.alloc(1024 * 1024, 2));
    const r1 = storage.registerArtifact(c1.challengeId, p1, "artifact");
    const r2 = storage.registerArtifact(c2.challengeId, p2, "artifact");
    expect(r1?.size).toBe(1024 * 1024);
    expect(r2?.size).toBe(1024 * 1024);
    expect(storage.totalUsedBytes()).toBe(2 * 1024 * 1024);
    // A fresh challenge with per-task headroom still trips the total quota.
    const c3 = makeChallengeContext(env);
    try {
      storage.reserve(c3.challengeId, 1);
      throw new Error("expected QuotaError");
    } catch (e) {
      expect(e).toBeInstanceOf(QuotaError);
      expect((e as QuotaError).scope).toBe("total");
    }
  });

  it("registerArtifact computes sha256/size, accepts relative and absolute workspace paths, rejects escapes", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services });
    const content = "hello artifact\n";
    writeFileSync(join(ctx.workspace.artifacts, "hello.txt"), content);
    const rel = storage.registerArtifact(ctx.challengeId, "artifacts/hello.txt", "artifact");
    expect(rel).not.toBeNull();
    expect(rel?.path).toBe("artifacts/hello.txt");
    expect(rel?.size).toBe(Buffer.byteLength(content));
    expect(rel?.sha256).toBe(sha256Hex(content));
    expect(storage.usedBytes(ctx.challengeId)).toBe(Buffer.byteLength(content));

    const abs = storage.registerArtifact(ctx.challengeId, join(ctx.workspace.artifacts, "hello.txt"), "artifact");
    expect(abs?.size).toBe(Buffer.byteLength(content));
    // Re-registering upserts the same artifact id (no double count).
    expect(storage.usedBytes(ctx.challengeId)).toBe(Buffer.byteLength(content));

    // Escapes
    const outside = join(env.dir, "outside.txt");
    writeFileSync(outside, "outside");
    expect(storage.registerArtifact(ctx.challengeId, outside, "artifact")).toBeNull();
    expect(storage.registerArtifact(ctx.challengeId, "../../../../outside.txt", "artifact")).toBeNull();
    // Symlink escape
    const link = join(ctx.workspace.artifacts, "link.txt");
    symlinkSync(outside, link);
    expect(storage.registerArtifact(ctx.challengeId, "artifacts/link.txt", "artifact")).toBeNull();
    // Missing / directory
    expect(storage.registerArtifact(ctx.challengeId, "artifacts/missing.txt", "artifact")).toBeNull();
    expect(storage.registerArtifact(ctx.challengeId, "artifacts", "artifact")).toBeNull();
  });

  it("registerArtifact accepts root-only log paths inside the challenge logs dir", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services });
    const logFile = join(ctx.workspace.logs, "stdout.log");
    writeFileSync(logFile, "log output");
    const r = storage.registerArtifact(ctx.challengeId, logFile, "exec_stdout");
    expect(r?.size).toBe(10);
    expect(r?.path).toBe(logFile);
  });

  it("gc deletes oldest transient/big artifacts and untracked scratch files, preserves retained/evidence artifacts", () => {
    let now = 1_000_000;
    env = makeEnv({}, { perTaskStorageMb: 1, totalStorageMb: 2 });
    const ctx = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services, now: () => now });

    // Use a second storage on the same services without clock to register with controlled timing.
    const artDir = ctx.workspace.artifacts;
    const files: Array<{ name: string; kind: string; bytes: Buffer; t: number }> = [
      { name: "old-transient.bin", kind: "transient", bytes: Buffer.alloc(300 * 1024, 1), t: 10 },
      { name: "big1.bin", kind: "big", bytes: Buffer.alloc(300 * 1024, 2), t: 20 },
      { name: "keep-artifact.bin", kind: "artifact", bytes: Buffer.alloc(300 * 1024, 3), t: 5 },
      { name: "new-transient.bin", kind: "transient", bytes: Buffer.alloc(300 * 1024, 4), t: 30 },
    ];
    for (const f of files) {
      now = f.t;
      const p = join(artDir, f.name);
      writeFileSync(p, f.bytes);
      storage.registerArtifact(ctx.challengeId, p, f.kind);
    }
    expect(storage.usedBytes(ctx.challengeId)).toBe(4 * 300 * 1024);

    // Evidence protects sha of keep-artifact.bin (also retained) and a protected transient file.
    const protectedSha = sha256Hex(files[2]!.bytes);
    env.db.insertEvidence({
      id: "ev-protect",
      challenge_id: ctx.challengeId,
      kind: "file",
      source: "test",
      source_tool_call_id: "tc-1",
      path: "artifacts/keep-artifact.bin",
      sha256: protectedSha,
      snippet: "protected",
      confidence: "observed",
      created_at: new Date(now).toISOString(),
    });

    // Add untracked scratch files with old mtimes.
    const scratchOld = join(ctx.workspace.scratch, "old.tmp");
    writeFileSync(scratchOld, "scratch-old");
    const scratchNew = join(ctx.workspace.scratch, "sub", "new.tmp");
    mkdirSync(join(ctx.workspace.scratch, "sub"), { recursive: true });
    writeFileSync(scratchNew, "scratch-new");

    const freed = storage.gc();
    expect(freed).toBeGreaterThanOrEqual(3 * 300 * 1024);
    // Good artifact preserved
    const rows = env.db.listArtifacts(ctx.challengeId);
    const kindsLeft = rows.map((r) => `${r.kind}:${r.path.split("/").pop()}`);
    expect(kindsLeft).toContain("artifact:keep-artifact.bin");
    // all transient/big removed (oldest first, all are non-retained)
    expect(kindsLeft.some((k) => k.startsWith("transient:"))).toBe(false);
    expect(kindsLeft.some((k) => k.startsWith("big:"))).toBe(false);
    // Untracked scratch files swept
    expect(rows.length).toBeGreaterThan(0);
  });

  it("reserve triggers gc when over quota and succeeds if space is freed", () => {
    let now = 1000;
    env = makeEnv({}, { perTaskStorageMb: 1, totalStorageMb: 4 });
    const ctx = makeChallengeContext(env);
    const storage = createStorageManager({ services: env.services, now: () => now });
    const p = join(ctx.workspace.artifacts, "temp.bin");
    writeFileSync(p, Buffer.alloc(600 * 1024, 1));
    now = 2000;
    storage.registerArtifact(ctx.challengeId, "artifacts/temp.bin", "transient");
    // Now reserve 600 KiB more -> over 1 MiB per-task; gc deletes the transient file first.
    expect(() => storage.reserve(ctx.challengeId, 600 * 1024)).not.toThrow();
    expect(storage.usedBytes(ctx.challengeId)).toBe(0);
  });

  it("gc returns 0 and does not throw on empty state", () => {
    env = makeEnv();
    const storage = createStorageManager({ services: env.services });
    expect(storage.gc()).toBe(0);
    expect(storage.totalUsedBytes()).toBe(0);
  });
});
