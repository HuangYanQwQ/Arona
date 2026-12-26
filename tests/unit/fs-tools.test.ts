import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsTools, MAX_READ_BYTES, MAX_WRITE_BYTES } from "../../src/tools/fs.js";
import type { ToolBuildDeps } from "../../src/contracts.js";
import type { AronaToolResult } from "../../src/types.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { makeChallengeContext, makeEnv, TEST_PROMPT_TOKEN, type TestEnv } from "./_helpers.js";

function makeFsDeps(env: TestEnv, deadlineMs?: number): ToolBuildDeps {
  const challenge = makeChallengeContext(env, deadlineMs !== undefined ? { deadlineMs } : {});
  return { services: env.services, challenge } as unknown as ToolBuildDeps;
}

async function call(tool: ToolDefinition, params: unknown, toolCallId = "tc-fs-1"): Promise<{ res: AronaToolResult; isError: boolean; text: string }> {
  const out = await tool.execute(toolCallId, params as never, undefined, undefined, {} as never);
  const text = out.content.map((c) => ("text" in c ? c.text : "")).join("");
  return { res: out.details as AronaToolResult, isError: out.isError === true, text };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} not found`);
  return t;
}

describe("fs tools", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("exposes the five workspace fs tools", () => {
    env = makeEnv();
    const tools = createFsTools(makeFsDeps(env));
    expect(tools.map((t) => t.name).sort()).toEqual(["arona_edit", "arona_grep", "arona_ls", "arona_read", "arona_write"]);
  });

  it("rejects traversal, absolute paths, symlink escape and state paths", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const read = toolByName(tools, "arona_read");
    const write = toolByName(tools, "arona_write");

    const outside = join(env.dir, "outside.txt");
    writeFileSync(outside, "outside-secret");
    writeFileSync(join(deps.challenge.workspace.root, "inside.txt"), "inside");
    mkdirSync(join(deps.challenge.workspace.root, "sub"), { recursive: true });
    symlinkSync(outside, join(deps.challenge.workspace.root, "sub", "escape-link.txt"));
    symlinkSync(env.stateDir, join(deps.challenge.workspace.root, "state-link"));

    for (const bad of ["../outside.txt", "/etc/passwd", outside, "sub/../../outside.txt"]) {
      const r = await call(read, { path: bad });
      expect(r.res.ok).toBe(false);
    }
    // Symlink escape read
    const r1 = await call(read, { path: "sub/escape-link.txt" });
    expect(r1.res.ok).toBe(false);
    expect(r1.res.summary).toMatch(/symlink|evades|outside|escapes/);
    // Symlink dir escape
    const r2 = await call(read, { path: "state-link/state.sqlite" });
    expect(r2.res.ok).toBe(false);

    // Writes rejected outside / symlink
    const w1 = await call(write, { path: "../pwned.txt", content: "x" });
    expect(w1.res.ok).toBe(false);
    const w2 = await call(write, { path: "/tmp/arona-pwned.txt", content: "x" });
    expect(w2.res.ok).toBe(false);
    const w3 = await call(write, { path: "sub/escape-link.txt", content: "overwritten" });
    expect(w3.res.ok).toBe(false);
    const w4 = await call(write, { path: "state-link/evil.txt", content: "x" });
    expect(w4.res.ok).toBe(false);

    // Legit read still works and echoes a workspace-relative path only
    const good = await call(read, { path: "inside.txt" });
    expect(good.res.ok).toBe(true);
    expect(good.res.summary).toContain("inside");
    expect(good.text).not.toContain(deps.challenge.workspace.root);
    expect(good.res.data).toMatchObject({ path: "inside.txt" });
  });

  it("enforces write size limit and creates parent directories inside workspace", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const write = toolByName(tools, "arona_write");
    const tooBig = await call(write, { path: "scratch/big.txt", content: "a".repeat(MAX_WRITE_BYTES + 1) });
    expect(tooBig.res.ok).toBe(false);
    expect(tooBig.res.summary).toMatch(/exceeds max size/);
    const ok = await call(write, { path: "artifacts/nested/dir/file.txt", content: "hello world\n" });
    expect(ok.res.ok).toBe(true);
    expect(ok.res.data).toMatchObject({ path: "artifacts/nested/dir/file.txt", bytes: 12 });
    // Overwrite + append
    const ap = await call(write, { path: "artifacts/nested/dir/file.txt", content: "more\n", append: true });
    expect(ap.res.ok).toBe(true);
    const rd = await call(toolByName(tools, "arona_read"), { path: "artifacts/nested/dir/file.txt" });
    expect(rd.res.summary).toBe("hello world\nmore\n");
  });

  it("read supports offset/limit and caps bytes; redacts secrets; reports binary files", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const read = toolByName(tools, "arona_read");
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    writeFileSync(join(deps.challenge.workspace.root, "lines.txt"), lines);
    const r = await call(read, { path: "lines.txt", offset: 5, limit: 3 });
    expect(r.res.ok).toBe(true);
    expect(r.res.summary).toBe("line-5\nline-6\nline-7");
    expect(r.res.data).toMatchObject({ offset: 5, lines: 3, truncated: true });

    // Byte cap on a big text file
    writeFileSync(join(deps.challenge.workspace.root, "big.txt"), "A".repeat(MAX_READ_BYTES + 5000));
    const big = await call(read, { path: "big.txt" });
    expect(big.res.ok).toBe(true);
    expect(big.res.data).toMatchObject({ truncated: true });
    expect(Buffer.byteLength(big.res.summary, "utf8")).toBeLessThanOrEqual(MAX_READ_BYTES);

    // Secret redaction
    writeFileSync(join(deps.challenge.workspace.root, "secret.txt"), `token=${TEST_PROMPT_TOKEN}\n`);
    const sec = await call(read, { path: "secret.txt" });
    expect(sec.res.summary).not.toContain(TEST_PROMPT_TOKEN);
    expect(sec.res.summary).toContain("[REDACTED]");

    // Binary file
    writeFileSync(join(deps.challenge.workspace.root, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255]));
    const bin = await call(read, { path: "bin.dat" });
    expect(bin.res.ok).toBe(true);
    expect(bin.res.summary).toMatch(/\[binary file, 6 bytes\]/);
  });

  it("edit requires a unique exact match and returns a diff summary", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const write = toolByName(tools, "arona_write");
    const edit = toolByName(tools, "arona_edit");
    await call(write, { path: "scratch/code.txt", content: "alpha\nbeta\ngamma\nbeta\n" });
    const notUnique = await call(edit, { path: "scratch/code.txt", old_string: "beta", new_string: "BETA" });
    expect(notUnique.res.ok).toBe(false);
    expect(notUnique.res.summary).toMatch(/not unique/);
    const notFound = await call(edit, { path: "scratch/code.txt", old_string: "delta", new_string: "DELTA" });
    expect(notFound.res.ok).toBe(false);
    const ok = await call(edit, { path: "scratch/code.txt", old_string: "alpha", new_string: "ALPHA\nALPHA2" });
    expect(ok.res.ok).toBe(true);
    expect(ok.res.summary).toMatch(/edited scratch\/code.txt at line 1/);
    expect(ok.res.data).toMatchObject({ lines_added: 2, lines_removed: 1, lines_delta: 1 });
    const rd = await call(toolByName(tools, "arona_read"), { path: "scratch/code.txt" });
    expect(rd.res.summary.startsWith("ALPHA\nALPHA2\nbeta")).toBe(true);
  });

  it("ls lists recursively with sizes/limits and does not follow symlinks", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const ls = toolByName(tools, "arona_ls");
    writeFileSync(join(deps.challenge.workspace.root, "a.txt"), "12345");
    writeFileSync(join(deps.challenge.workspace.root, "b.txt"), "123");
    mkdirSync(join(deps.challenge.workspace.root, "d1", "d2", "d3", "d4", "d5"), { recursive: true });
    writeFileSync(join(deps.challenge.workspace.root, "d1", "d2", "d3", "d4", "d5", "deep.txt"), "deep");
    symlinkSync(join(env.dir, "outside.txt"), join(deps.challenge.workspace.root, "link.txt"));
    const r = await call(ls, { depth: 4 });
    expect(r.res.ok).toBe(true);
    const entries = (r.res.data as { entries: Array<{ path: string; type: string; size: number }> }).entries;
    expect(entries.find((e) => e.path === "a.txt")).toMatchObject({ type: "file", size: 5 });
    expect(entries.find((e) => e.path === "b.txt")).toMatchObject({ type: "file", size: 3 });
    expect(entries.find((e) => e.path === "link.txt")).toMatchObject({ type: "symlink" });
    // depth 4 should include deep.txt (d1/d2/d3/d4/d5 is depth 5 -> not listed)
    const deepEntries = entries.filter((e) => e.path.includes("deep.txt"));
    expect(deepEntries.length).toBe(0);
    const r2 = await call(ls, { depth: 4, limit: 2 });
    expect(r2.res.ok).toBe(true);
    expect((r2.res.data as { truncated: boolean }).truncated).toBe(true);
    expect((r2.res.data as { entries: unknown[] }).entries.length).toBe(2);
  });

  it("grep finds regex matches with file:line, skips binary and large files, caps at 200", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const grep = toolByName(tools, "arona_grep");
    writeFileSync(join(deps.challenge.workspace.root, "one.txt"), "hello world\nFLAG{abc}\nbye\n");
    writeFileSync(join(deps.challenge.workspace.root, "two.txt"), "nothing\nflag{xyz}\n");
    writeFileSync(join(deps.challenge.workspace.root, "bin.dat"), Buffer.concat([Buffer.from([0, 1, 0, 2]), Buffer.from("flag{hidden}")]));
    writeFileSync(join(deps.challenge.workspace.root, "huge.txt"), "flag{x}\n".repeat(300_000));
    const r = await call(grep, { pattern: "flag\\{", ignore_case: true });
    expect(r.res.ok).toBe(true);
    const matches = (r.res.data as { matches: Array<{ path: string; line: number; text: string }>; count: number }).matches;
    expect(matches.map((m) => `${m.path}:${m.line}`)).toEqual(["one.txt:2", "two.txt:2"]);
    expect(r.res.summary).toContain("one.txt:2: FLAG{abc}");
    expect(r.res.summary).not.toContain("hidden");

    // Path restriction
    const r2 = await call(grep, { pattern: "flag", path: "two.txt", ignore_case: true });
    expect((r2.res.data as { count: number }).count).toBe(1);

    // Invalid regex
    const bad = await call(grep, { pattern: "(" });
    expect(bad.res.ok).toBe(false);

    // Match cap
    writeFileSync(join(deps.challenge.workspace.root, "many.txt"), "needle\n".repeat(300));
    const capped = await call(grep, { pattern: "needle", path: "many.txt" });
    expect((capped.res.data as { count: number; truncated: boolean }).count).toBe(200);
    expect((capped.res.data as { truncated: boolean }).truncated).toBe(true);
  });

  it("returns a deadline-exceeded error when the task deadline is in the past", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env, Date.now() - 1000);
    const tools = createFsTools(deps);
    for (const t of tools) {
      const r = await call(t, { path: ".", pattern: "x", content: "x", old_string: "a", new_string: "b" });
      expect(r.res.ok).toBe(false);
      expect(r.res.summary).toMatch(/deadline exceeded/i);
    }
  });
});

describe("fs write symlink hardening", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("rejects writing through an intermediate symlinked directory", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const write = toolByName(tools, "arona_write");
    const outsideDir = join(env.dir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(deps.challenge.workspace.root, "linkdir"));
    const r = await call(write, { path: "linkdir/pwn.txt", content: "x" });
    expect(r.res.ok).toBe(false);
    expect(r.res.summary).toMatch(/symlink|escapes/);
  });

  it("rejects edits escaping via symlink", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    const tools = createFsTools(deps);
    const edit = toolByName(tools, "arona_edit");
    const outside = join(env.dir, "outside.txt");
    writeFileSync(outside, "alpha");
    symlinkSync(outside, join(deps.challenge.workspace.root, "link.txt"));
    const r = await call(edit, { path: "link.txt", old_string: "alpha", new_string: "beta" });
    expect(r.res.ok).toBe(false);
    expect(r.res.summary).toMatch(/symlink|escapes/);
    expect(readFileSyncText(outside)).toBe("alpha");
  });

  it("denies reading or writing the reserved supervisor handoff directory", async () => {
    env = makeEnv();
    const deps = makeFsDeps(env);
    // Create the supervisor directory + handoff file as the supervisor would.
    const supDir = join(deps.challenge.workspace.root, ".arona-supervisor");
    mkdirSync(supDir, { recursive: true });
    writeFileSync(join(supDir, "handoff.json"), '{"outcome":"partial"}\n');
    const tools = createFsTools(deps);
    const read = toolByName(tools, "arona_read");
    const write = toolByName(tools, "arona_write");
    const ls = toolByName(tools, "arona_ls");
    const rRead = await call(read, { path: ".arona-supervisor/handoff.json" });
    expect(rRead.res.ok).toBe(false);
    expect(String(rRead.res.error ?? rRead.res.summary)).toMatch(/reserved supervisor directory/i);
    const rWrite = await call(write, { path: ".arona-supervisor/handoff.json", content: '{"outcome":"completed"}' });
    expect(rWrite.res.ok).toBe(false);
    expect(String(rWrite.res.error ?? rWrite.res.summary)).toMatch(/reserved supervisor directory/i);
    expect(readFileSyncText(join(supDir, "handoff.json"))).toBe('{"outcome":"partial"}\n');
    const rLs = await call(ls, { path: ".arona-supervisor" });
    expect(rLs.res.ok).toBe(false);
    // A symlink alias pointing at the reserved directory is rejected too (realpath check).
    symlinkSync(supDir, join(deps.challenge.workspace.root, "alias-supervisor"));
    const rAlias = await call(read, { path: "alias-supervisor/handoff.json" });
    expect(rAlias.res.ok).toBe(false);
    expect(String(rAlias.res.error ?? rAlias.res.summary)).toMatch(/reserved supervisor directory/i);
    // Normal workspace files are unaffected.
    const rOk = await call(write, { path: "artifacts/plan.md", content: "- plan\n" });
    expect(rOk.res.ok).toBe(true);
  });
});

function readFileSyncText(p: string): string {
  return readFileSync(p, "utf8");
}
