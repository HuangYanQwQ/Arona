import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEvidenceService, EvidenceError, MAX_SNIPPET_BYTES, TRUNCATION_MARKER } from "../../src/tools/evidence.js";
import { sha256Hex } from "../../src/state/db.js";
import type { ExecResult } from "../../src/types.js";
import { makeChallengeContext, makeEnv, TEST_PROMPT_TOKEN, type TestEnv } from "./_helpers.js";

function fakeExec(stdout: string, stderr = "", extra: Partial<ExecResult> = {}): ExecResult {
  return {
    schemaVersion: 1,
    requestId: "tc-1",
    ok: true,
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 10,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    ...extra,
  };
}

describe("evidence service", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("bindToolCall upserts a tool_calls row with args/result summaries and artifact hash", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    const logFile = join(ctx.workspace.logs, "tc-42.stdout.log");
    writeFileSync(logFile, "flag output line\n");
    ev.bindToolCall({
      challengeId: ctx.challengeId,
      toolCallId: "tc-42",
      artifactPath: logFile,
      snippet: "flag output line",
      toolName: "arona_bash",
    });
    const row = env.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get("tc-42") as Record<string, unknown>;
    expect(row["challenge_id"]).toBe(ctx.challengeId);
    expect(row["tool_name"]).toBe("arona_bash");
    expect(row["artifact_path"]).toBe(logFile);
    expect(row["sha256"]).toBe(sha256Hex("flag output line\n"));
    expect(row["result_summary"]).toContain("flag output line");

    // Upsert updates the same row (no duplicates, created_at preserved)
    const createdAt = row["created_at"];
    ev.bindToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-42", toolName: "arona_bash", snippet: "updated summary" });
    const rows = env.db.prepare("SELECT * FROM tool_calls WHERE id = ?").all("tc-42") as Array<Record<string, unknown>>;
    expect(rows.length).toBe(1);
    expect(rows[0]!["result_summary"]).toBe("updated summary");
    expect(rows[0]!["created_at"]).toBe(createdAt);
    // artifact path preserved across partial upsert
    expect(rows[0]!["artifact_path"]).toBe(logFile);
  });

  it("recordCommandOutput hashes stdout+stderr, dedupes by fingerprint, and redacts/truncates", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    const stdout = `token=${TEST_PROMPT_TOKEN} flag{local}\n`;
    const exec = fakeExec(stdout, "warn line\n");
    const rec = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-1", exec });
    expect(rec.id).toMatch(/^ev-/);
    expect(rec.kind).toBe("command_output");
    expect(rec.confidence).toBe("observed");
    expect(rec.sourceToolCallId).toBe("tc-1");
    expect(rec.sha256).toBe(sha256Hex(`${stdout}\n---stderr---\nwarn line\n`));
    expect(rec.snippet).toContain("flag{local}");
    expect(rec.snippet).not.toContain(TEST_PROMPT_TOKEN);
    expect(rec.snippet).toContain("[REDACTED]");

    // Same challenge + sha + toolCallId => same id
    const again = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-1", exec });
    expect(again.id).toBe(rec.id);
    expect(ev.list(ctx.challengeId).length).toBe(1);

    // Different toolCallId (same output) => new record
    const otherCall = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-2", exec });
    expect(otherCall.id).not.toBe(rec.id);
    expect(ev.list(ctx.challengeId).length).toBe(2);
  });

  it("recordCommandOutput uses stderr when stdout is empty and adds extraSnippet + truncation marker", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    const exec = fakeExec("", "only-stderr\n");
    const rec = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-s", exec, extraSnippet: "http 200" });
    expect(rec.snippet).toContain("only-stderr");
    expect(rec.snippet).toContain("[extra] http 200");

    const big = "X".repeat(10_000);
    const recBig = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-big", exec: fakeExec(big, "", { stdoutTruncated: true }) });
    expect(Buffer.byteLength(recBig.snippet, "utf8")).toBeLessThanOrEqual(MAX_SNIPPET_BYTES);
    expect(recBig.snippet.endsWith(TRUNCATION_MARKER)).toBe(true);
  });

  it("recordFromToolCall requires an existing tool_calls row for the same challenge (cannot fabricate)", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const other = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    expect(() =>
      ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "missing-call", kind: "command_output", confidence: "observed" }),
    ).toThrowError(EvidenceError);
    try {
      ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "missing-call", kind: "observation", confidence: "observed" });
    } catch (e) {
      expect((e as EvidenceError).code).toBe("TOOL_CALL_NOT_FOUND");
    }

    // Cross-challenge binding is rejected
    ev.bindToolCall({ challengeId: other.challengeId, toolCallId: "tc-cross", toolName: "arona_bash", snippet: "secret other" });
    expect(() =>
      ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-cross", kind: "observation", confidence: "observed" }),
    ).toThrowError(EvidenceError);
  });

  it("recordFromToolCall derives snippet from stored artifact (bounded 4KiB, redacted) and dedupes", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    const logFile = join(ctx.workspace.logs, "tc-art.stdout.log");
    writeFileSync(logFile, `start ${TEST_PROMPT_TOKEN}\n` + "Z".repeat(6000));
    ev.bindToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-art", artifactPath: logFile, snippet: "ignored because artifact exists", toolName: "arona_bash" });
    const rec = ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-art", kind: "observation", confidence: "verified", note: "my note" });
    expect(rec.kind).toBe("observation");
    expect(rec.confidence).toBe("verified");
    expect(rec.sha256).toBe(sha256Hex(readAll(logFile)));
    expect(rec.snippet).toContain("[REDACTED]");
    expect(rec.snippet).not.toContain(TEST_PROMPT_TOKEN);
    expect(rec.snippet).toContain(TRUNCATION_MARKER);
    expect(rec.snippet).toContain("[note] my note");
    expect(Buffer.byteLength(rec.snippet, "utf8")).toBeLessThanOrEqual(MAX_SNIPPET_BYTES);

    // Dedupe returns the existing record even with a different kind/confidence
    const dup = ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-art", kind: "http", confidence: "hypothesis" });
    expect(dup.id).toBe(rec.id);
    expect(ev.list(ctx.challengeId).length).toBe(1);
  });

  it("recordFromToolCall requires a real arona_bash output (artifact or hash), never evidence-tool rows", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    // A bare bind with a summary but no artifact/hash cannot be promoted to evidence.
    ev.bindToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-sum", toolName: "arona_bash", snippet: "summary-only output" });
    expect(() => ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-sum", kind: "command_output", confidence: "observed" })).toThrowError(EvidenceError);
    // The evidence tool's own call row can never back command_output/http/observation evidence.
    ev.bindToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-ev", toolName: "arona_record_evidence", snippet: "file evidence binding" });
    expect(() => ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-ev", kind: "command_output", confidence: "observed" })).toThrowError(/must derive from an arona_bash/);
    // A real arona_bash call with a hash (as bindToolCall records after exec) works and dedupes.
    ev.bindToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-exec", toolName: "arona_bash", snippet: "exec output", sha256: sha256Hex("exec output") });
    const rec = ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-exec", kind: "command_output", confidence: "observed" });
    expect(rec.snippet).toContain("exec output");
    const dup = ev.recordFromToolCall({ challengeId: ctx.challengeId, toolCallId: "tc-exec", kind: "command_output", confidence: "observed" });
    expect(dup.id).toBe(rec.id);
  });

  it("recordFile records existing regular workspace files, rejects escapes/symlinks/missing, dedupes", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    mkdirSync(join(ctx.workspace.root, "evidence"), { recursive: true });
    const file = join(ctx.workspace.root, "evidence", "proof.txt");
    writeFileSync(file, "proof-content\n");
    const rec = ev.recordFile({ challengeId: ctx.challengeId, toolCallId: "tc-f", workspace: ctx.workspace, relativePath: "evidence/proof.txt" });
    expect(rec.kind).toBe("file");
    expect(rec.artifactPath).toBe("evidence/proof.txt");
    expect(rec.sha256).toBe(sha256Hex("proof-content\n"));
    expect(rec.snippet).toContain("proof-content");

    const dup = ev.recordFile({ challengeId: ctx.challengeId, toolCallId: "tc-f", workspace: ctx.workspace, relativePath: "evidence/proof.txt", confidence: "verified" });
    expect(dup.id).toBe(rec.id);
    expect(ev.list(ctx.challengeId).length).toBe(1);

    // Binary file
    writeFileSync(join(ctx.workspace.root, "evidence", "bin.dat"), Buffer.from([0, 0, 1, 2, 3]));
    const bin = ev.recordFile({ challengeId: ctx.challengeId, toolCallId: "tc-f2", workspace: ctx.workspace, relativePath: "evidence/bin.dat" });
    expect(bin.snippet).toBe("[binary file, 5 bytes]");

    // Escape cases
    const outside = join(env.dir, "outside.txt");
    writeFileSync(outside, "outside");
    symlinkSync(outside, join(ctx.workspace.root, "evidence", "link.txt"));
    for (const bad of ["../outside.txt", outside, "evidence/../../outside.txt", "evidence/link.txt", "evidence/missing.txt", "evidence", ""]) {
      expect(() => ev.recordFile({ challengeId: ctx.challengeId, toolCallId: "tc-f3", workspace: ctx.workspace, relativePath: bad })).toThrowError(EvidenceError);
    }
  });

  it("list/get return camelCase records and get is challenge-scoped", () => {
    env = makeEnv();
    const ctx = makeChallengeContext(env);
    const other = makeChallengeContext(env);
    const ev = createEvidenceService({ services: env.services });
    const rec = ev.recordCommandOutput({ challengeId: ctx.challengeId, toolCallId: "tc-1", exec: fakeExec("out") });
    expect(ev.get(ctx.challengeId, rec.id)?.id).toBe(rec.id);
    expect(ev.get(other.challengeId, rec.id)).toBeUndefined();
    const listed = ev.list(ctx.challengeId);
    expect(listed).toEqual([rec]);
    expect(Object.keys(listed[0]!)).toEqual(
      expect.arrayContaining(["id", "challengeId", "kind", "sourceToolCallId", "sha256", "snippet", "confidence", "createdAt"]),
    );
  });
});

function readAll(path: string): string {
  return readFileSync(path, "utf8");
}
