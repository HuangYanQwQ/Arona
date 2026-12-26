import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  buildTools,
  createAronaBashTool,
  createSubmitFlagTool,
  COMMANDER_TOOL_NAMES,
  SPECIALIST_TOOL_NAMES,
  toolResultJson,
} from "../../src/tools/index.js";
import { createEvidenceService } from "../../src/tools/evidence.js";
import { createStorageManager } from "../../src/state/artifacts.js";
import type { ChallengeContext, DelegateManager, EvidenceService, ExecRunner, StorageManager, SubmissionGate, ToolBuildDeps } from "../../src/contracts.js";
import type { AronaToolResult, ExecRequest, ExecResult, SubmitFlagInput } from "../../src/types.js";
import { sha256Hex } from "../../src/state/db.js";
import { makeChallengeContext, makeEnv, TEST_PROMPT_TOKEN, type TestEnv } from "./_helpers.js";

interface ToolCallOutcome {
  details: AronaToolResult;
  isError: boolean;
  text: string;
}

async function callTool(tool: ToolDefinition, params: unknown, toolCallId = "tc-1", signal?: AbortSignal): Promise<ToolCallOutcome> {
  const out = await tool.execute(toolCallId, params as never, signal, undefined, {} as never);
  const text = out.content.map((c) => ("text" in c ? c.text : "")).join("");
  return { details: out.details as AronaToolResult, isError: out.isError === true, text };
}

function makeDeps(env: TestEnv, role: "commander" | "specialist", overrides: Partial<ToolBuildDeps> = {}): ToolBuildDeps & { events: Array<Record<string, unknown>> } {
  const challenge = overrides.challenge ?? makeChallengeContext(env);
  const events: Array<Record<string, unknown>> = [];
  const deps: ToolBuildDeps = {
    services: env.services,
    challenge,
    executor: overrides.executor ?? { execute: async () => { throw new Error("executor not configured"); } },
    evidence: overrides.evidence ?? createEvidenceService({ services: env.services }),
    submission: overrides.submission ?? { submit: async () => { throw new Error("submission not configured"); } },
    storage: overrides.storage ?? createStorageManager({ services: env.services }),
    role,
    sessionId: "sess-1",
    delegate: overrides.delegate,
    onFinish: overrides.onFinish,
    getStatus: overrides.getStatus,
    onToolEvent: (e) => events.push(e as unknown as Record<string, unknown>),
  };
  return Object.assign(deps, { events });
}

function fakeExecutor(env: TestEnv, outcome: Partial<ExecResult> = {}, onRequest?: (req: Omit<ExecRequest, "schemaVersion">) => void): ExecRunner {
  return {
    execute: async (req, _opts) => {
      onRequest?.(req);
      const stdoutArtifact = req.outputDir ? join(req.outputDir, `${req.requestId}.stdout.log`) : undefined;
      if (stdoutArtifact && req.outputDir) {
        writeFileSync(stdoutArtifact, outcome.stdout ?? "ARTIFACT-STDOUT flag{local}\n");
      }
      const base: ExecResult = {
        schemaVersion: 1,
        requestId: req.requestId,
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 12,
        stdout: outcome.stdout ?? "ARTIFACT-STDOUT flag{local}\n",
        stderr: outcome.stderr ?? "",
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutBytes: Buffer.byteLength(outcome.stdout ?? "ARTIFACT-STDOUT flag{local}\n"),
        stderrBytes: Buffer.byteLength(outcome.stderr ?? ""),
        ...(stdoutArtifact ? { stdoutArtifact } : {}),
        ...outcome,
      };
      return base;
    },
  };
}

describe("buildTools role tool lists", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("commander gets exactly the 13 pinned tools; specialist gets exactly the 9", () => {
    env = makeEnv();
    const commander = buildTools(makeDeps(env, "commander"));
    const specialist = buildTools(makeDeps(env, "specialist"));
    expect(commander.map((t) => t.name)).toEqual([...COMMANDER_TOOL_NAMES]);
    expect(specialist.map((t) => t.name)).toEqual([...SPECIALIST_TOOL_NAMES]);
    expect(commander.length).toBe(13);
    expect(specialist.length).toBe(9);
    for (const forbidden of ["arona_submit_flag", "arona_delegate", "arona_delegate_wait", "arona_task_finish"]) {
      expect(specialist.find((t) => t.name === forbidden)).toBeUndefined();
    }
    // Every tool has a valid name/label/description/parameters/execute
    for (const t of [...commander, ...specialist]) {
      expect(typeof t.name).toBe("string");
      expect(typeof t.label).toBe("string");
      expect(t.description.length).toBeGreaterThan(10);
      expect((t.parameters as { type?: string }).type).toBe("object");
      expect(typeof t.execute).toBe("function");
    }
  });

  it("specialist calling submit/delegate/task_finish factories directly is rejected", async () => {
    env = makeEnv();
    const deps = makeDeps(env, "specialist", {
      submission: { submit: async () => { throw new Error("must not be called"); } },
    });
    const submit = createSubmitFlagTool(deps);
    const r1 = await callTool(submit, { candidate: "flag{x}", evidence_ids: ["ev-1"], rationale: "r" });
    expect(r1.details.ok).toBe(false);
    expect(r1.details.error).toBe("FORBIDDEN_ROLE");
    expect(r1.isError).toBe(true);
  });

  it("emits onToolEvent start/end with redacted/truncated args", async () => {
    env = makeEnv();
    const deps = makeDeps(env, "commander", {
      executor: fakeExecutor(env),
    });
    const tools = buildTools(deps);
    const bash = tools.find((t) => t.name === "arona_bash")!;
    const longSecret = `echo ${TEST_PROMPT_TOKEN} ` + "A".repeat(1000);
    const r = await callTool(bash, { command: longSecret }, "tc-evt");
    expect(r.details.ok).toBe(true);
    expect(deps.events.length).toBe(2);
    expect(deps.events[0]).toMatchObject({ type: "start", toolCallId: "tc-evt", toolName: "arona_bash" });
    expect(deps.events[1]).toMatchObject({ type: "end", toolCallId: "tc-evt", toolName: "arona_bash", isError: false });
    const args = String(deps.events[0]!["args"]);
    expect(args).not.toContain(TEST_PROMPT_TOKEN);
    expect(args).toContain("[REDACTED]");
    expect(args.length).toBeLessThanOrEqual(260);
  });

  it("never throws: tool failures become redacted structured isError results, and a throwing wrapper is caught", async () => {
    env = makeEnv();
    // Failure inside a tool's own try/catch: structured error, redacted.
    const deps = makeDeps(env, "commander", {
      evidence: {
        list: () => {
          throw new Error(`boom ${TEST_PROMPT_TOKEN} Authorization: Bearer abcdefghijklmnopqrstuvwxyz`);
        },
      } as unknown as EvidenceService,
    });
    const tools = buildTools(deps);
    const list = tools.find((t) => t.name === "arona_list_evidence")!;
    const r = await callTool(list, {});
    expect(r.isError).toBe(true);
    expect(r.details.ok).toBe(false);
    expect(r.details.error).toBeDefined();
    expect(r.text).not.toContain(TEST_PROMPT_TOKEN);
    expect(r.text).not.toContain("abcdefghijklmnopqrstuvwxyz");

    // Failure outside a tool's try/catch (malformed service return): wrapTool catches and returns "<tool error>".
    const depsBad = makeDeps(env, "commander", {
      evidence: { list: () => ({ not: "an array" }) as never } as unknown as EvidenceService,
    });
    const listBad = buildTools(depsBad).find((t) => t.name === "arona_list_evidence")!;
    const rBad = await callTool(listBad, {}, "tc-bad-shape");
    expect(rBad.isError).toBe(true);
    expect(rBad.details.ok).toBe(false);
    expect(rBad.details.summary).toBe("<tool error>");
    expect(rBad.details.error).toBeDefined();

    // A throwing onToolEvent observer never breaks tool execution.
    const depsEvt = makeDeps(env, "commander", { executor: fakeExecutor(env) });
    depsEvt.onToolEvent = () => {
      throw new Error("observer blew up");
    };
    const bashEvt = buildTools(depsEvt).find((t) => t.name === "arona_bash")!;
    const rEvt = await callTool(bashEvt, { command: "true" }, "tc-evt-throw");
    expect(rEvt.details.ok).toBe(true);
  });
});

describe("arona_bash", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("builds a locked-down ExecRequest and maps artifacts/tool_call_id without leaking paths", async () => {
    env = makeEnv({ ARONA_COMMAND_TIMEOUT_SECONDS: "120", ARONA_MAX_OUTPUT_BYTES: "4096" });
    let capturedReq: Omit<ExecRequest, "schemaVersion"> | undefined;
    const challenge = makeChallengeContext(env);
    const deps = makeDeps(env, "commander", { challenge, executor: fakeExecutor(env, { stdout: `out ${TEST_PROMPT_TOKEN}\n` }, (req) => (capturedReq = req)) });
    const tools = buildTools(deps);
    const bash = tools.find((t) => t.name === "arona_bash")!;
    const r = await callTool(bash, { command: "id; cat /etc/hostname" }, "tc-bash-1");

    expect(capturedReq).toBeDefined();
    const req = capturedReq!;
    expect(req.requestId).toBe("tc-bash-1");
    expect(req.challengeId).toBe(challenge.challengeId);
    expect(req.uid).toBe(challenge.toolUid);
    expect(req.gid).toBe(challenge.toolGid);
    expect(req.cwd).toBe(challenge.workspace.scratch);
    expect(req.workspaceRoot).toBe(challenge.workspace.root);
    expect(req.argv).toEqual(["/bin/bash", "-lc", "id; cat /etc/hostname"]);
    expect(Object.keys(req.env).sort()).toEqual(["HOME", "LANG", "PATH", "TERM", "TMPDIR"]);
    expect(req.env.HOME).toBe(challenge.workspace.home);
    expect(req.env.TMPDIR).toBe(challenge.workspace.tmp);
    expect(req.env.TERM).toBe("dumb");
    expect(req.env.PATH).toBe("/usr/local/bin:/usr/local/sbin:/usr/bin:/sbin:/bin:/usr/local/go/bin:/root/.cargo/bin:/usr/local/py-utils/bin");
    expect(JSON.stringify(req.env)).not.toMatch(/TOKEN|KEY|SECRET|BENCHMARK|LLM_/);
    expect(req.timeoutMs).toBe(120_000);
    expect(req.maxOutputBytes).toBe(4096);
    expect(req.maxFileBytes).toBe(env.config.runtime.perTaskStorageMb * 1024 * 1024);
    expect(req.outputDir).toBe(challenge.workspace.logs);
    expect(req.rlimits).toEqual({ nofile: 1024, nproc: 256, fsize: req.maxFileBytes, as: 8 * 1024 * 1024 * 1024 });

    // Model-facing result
    expect(r.details.ok).toBe(true);
    expect(r.isError).toBe(false);
    expect(r.details.timed_out).toBe(false);
    expect(r.details.exit_code).toBe(0);
    expect(r.details.summary).not.toContain(TEST_PROMPT_TOKEN);
    expect(r.details.summary).toContain("[REDACTED]");
    expect(r.details.artifacts).toEqual(["out-tc-bash-1"]);
    expect(r.details.stored_output_path).toBe("out-tc-bash-1");
    expect((r.details.data as Record<string, unknown>)["tool_call_id"]).toBe("tc-bash-1");
    expect((r.details.data as Record<string, unknown>)["artifact_ids"]).toEqual(["out-tc-bash-1"]);
    expect((r.details.data as Record<string, unknown>)["exit_code"]).toBe(0);
    // No absolute state/root paths in model-facing JSON
    expect(r.text).not.toContain(challenge.workspace.root);
    expect(r.text).not.toContain(env.stateDir);
    expect(r.text).not.toContain(env.workspaceDir);

    // Tool call row bound (root-only absolute artifact path stored in DB, not returned)
    const tcRow = env.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get("tc-bash-1") as Record<string, unknown>;
    expect(tcRow["challenge_id"]).toBe(challenge.challengeId);
    expect(tcRow["tool_name"]).toBe("arona_bash");
    expect(String(tcRow["artifact_path"])).toContain(challenge.workspace.logs);
    expect(tcRow["sha256"]).toBe(sha256Hex(`out ${TEST_PROMPT_TOKEN}\n`));
    // Artifact registered in storage/DB
    const arts = env.db.listArtifacts(challenge.challengeId);
    expect(arts.length).toBe(1);
    expect(arts[0]!.kind).toBe("exec_stdout");
    expect(arts[0]!.size).toBeGreaterThan(0);

    // record evidence from this tool call works and is derived from the artifact
    const rec = await callTool(tools.find((t) => t.name === "arona_record_evidence")!, {
      kind: "command_output",
      source_tool_call_id: "tc-bash-1",
      confidence: "observed",
    }, "tc-rec-1");
    expect(rec.details.ok).toBe(true);
    expect(rec.details.evidence_ids?.length).toBe(1);
    expect(rec.details.summary).not.toContain(TEST_PROMPT_TOKEN);
  });

  it("clamps timeout_s to configured maximum and rejects background=true with guidance", async () => {
    env = makeEnv({ ARONA_COMMAND_TIMEOUT_SECONDS: "30" });
    let capturedReq: Omit<ExecRequest, "schemaVersion"> | undefined;
    const deps = makeDeps(env, "commander", { executor: fakeExecutor(env, {}, (req) => (capturedReq = req)) });
    const tools = buildTools(deps);
    const bash = tools.find((t) => t.name === "arona_bash")!;
    await callTool(bash, { command: "true", timeout_s: 500 }, "tc-clamp");
    expect(capturedReq?.timeoutMs).toBe(30_000);
    await callTool(bash, { command: "true", timeout_s: 5 }, "tc-short");
    expect(capturedReq?.timeoutMs).toBe(5_000);

    const bg = await callTool(bash, { command: "sleep 10", background: true }, "tc-bg");
    expect(bg.details.ok).toBe(false);
    expect(bg.isError).toBe(true);
    expect(bg.details.summary).toContain("background=true is not supported");
    expect(bg.details.summary).toContain("nohup/setsid");
  });

  it("keeps ok:false / exit_code for nonzero exits (isError false) and flags timeouts", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env);
    // nonzero exit
    const depsExit = makeDeps(env, "commander", {
      challenge,
      executor: {
        execute: async (req) => ({
          schemaVersion: 1,
          requestId: req.requestId,
          ok: false,
          exitCode: 2,
          signal: null,
          timedOut: false,
          durationMs: 5,
          stdout: "",
          stderr: "boom\n",
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutBytes: 0,
          stderrBytes: 5,
          error: "exit code 2",
        }),
      },
    });
    const bashExit = buildTools(depsExit).find((t) => t.name === "arona_bash")!;
    const rExit = await callTool(bashExit, { command: "exit 2" }, "tc-exit");
    expect(rExit.details.ok).toBe(false);
    expect(rExit.isError).toBe(false);
    expect(rExit.details.exit_code).toBe(2);
    expect(rExit.details.summary).toContain("boom");

    // timeout (binary reports timedOut:true, exitCode null)
    const depsTo = makeDeps(env, "commander", {
      challenge,
      executor: {
        execute: async (req) => ({
          schemaVersion: 1,
          requestId: req.requestId,
          ok: false,
          exitCode: null,
          signal: "SIGKILL",
          timedOut: true,
          durationMs: 90000,
          stdout: "partial",
          stderr: "",
          stdoutTruncated: true,
          stderrTruncated: false,
          stdoutBytes: 7,
          stderrBytes: 0,
          error: "timed out",
          errorCode: "EXEC_TIMEOUT",
        }),
      },
    });
    const bashTo = buildTools(depsTo).find((t) => t.name === "arona_bash")!;
    const rTo = await callTool(bashTo, { command: "sleep 999" }, "tc-timeout");
    expect(rTo.details.ok).toBe(false);
    expect(rTo.details.timed_out).toBe(true);
    expect(rTo.isError).toBe(true);
    expect(rTo.details.summary).toContain("timed out");
    expect((rTo.details.data as Record<string, unknown>)["timed_out"]).toBe(true);
    expect((rTo.details.data as Record<string, unknown>)["tool_call_id"]).toBe("tc-timeout");
  });

  it("returns structured errors for missing binary/executor exceptions and past deadline", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env);
    const deps = makeDeps(env, "commander", {
      challenge,
      executor: {
        execute: async (req) => ({
          schemaVersion: 1,
          requestId: req.requestId,
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: 0,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutBytes: 0,
          stderrBytes: 0,
          error: "binary not found",
          errorCode: "EXEC_NOT_FOUND",
        }),
      },
    });
    const bash = buildTools(deps).find((t) => t.name === "arona_bash")!;
    const r = await callTool(bash, { command: "true" }, "tc-nf");
    expect(r.details.ok).toBe(false);
    expect(r.isError).toBe(true);
    expect((r.details.data as Record<string, unknown>)["error_code"]).toBe("EXEC_NOT_FOUND");

    // executor throws -> caught by tool
    const depsThrow = makeDeps(env, "commander", {
      challenge,
      executor: { execute: async () => { throw new Error(`spawn blew up ${TEST_PROMPT_TOKEN}`); } },
    });
    const rThrow = await callTool(buildTools(depsThrow).find((t) => t.name === "arona_bash")!, { command: "true" }, "tc-throw");
    expect(rThrow.details.ok).toBe(false);
    expect(rThrow.isError).toBe(true);
    expect(rThrow.details.error).not.toContain(TEST_PROMPT_TOKEN);

    // past deadline
    const past = makeChallengeContext(env, { deadlineMs: Date.now() - 1000 });
    const depsPast = makeDeps(env, "commander", { challenge: past, executor: fakeExecutor(env) });
    const tools = buildTools(depsPast);
    const rPast = await callTool(tools.find((t) => t.name === "arona_bash")!, { command: "true" }, "tc-past");
    expect(rPast.details.ok).toBe(false);
    expect(rPast.details.summary).toMatch(/deadline exceeded/i);
    expect(rPast.isError).toBe(true);
    const rEvPast = await callTool(tools.find((t) => t.name === "arona_record_evidence")!, { kind: "command_output", source_tool_call_id: "x" }, "tc-past2");
    expect(rEvPast.details.ok).toBe(false);
    expect(rEvPast.details.summary).toMatch(/deadline exceeded/i);
  });

  it("honors AbortSignal passed to execute", async () => {
    env = makeEnv();
    let seenSignal: AbortSignal | undefined;
    const deps = makeDeps(env, "commander", {
      executor: {
        execute: async (req, opts) => {
          seenSignal = opts?.signal;
          return {
            schemaVersion: 1, requestId: req.requestId, ok: false, exitCode: null, signal: "SIGKILL", timedOut: false, durationMs: 1,
            stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0, errorCode: "ABORTED", error: "aborted",
          };
        },
      },
    });
    const controller = new AbortController();
    const bash = buildTools(deps).find((t) => t.name === "arona_bash")!;
    const r = await callTool(bash, { command: "true" }, "tc-abort", controller.signal);
    expect(seenSignal).toBe(controller.signal);
    expect(r.details.ok).toBe(false);
    expect((r.details.data as Record<string, unknown>)["error_code"]).toBe("ABORTED");
  });
});

describe("arona_record_evidence / arona_list_evidence", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("rejects fabricated text (no source_tool_call_id; unknown tool call; raw snippet param not accepted)", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env);
    const deps = makeDeps(env, "commander", { challenge, executor: fakeExecutor(env) });
    const tools = buildTools(deps);
    const record = tools.find((t) => t.name === "arona_record_evidence")!;
    const list = tools.find((t) => t.name === "arona_list_evidence")!;

    const r1 = await callTool(record, { kind: "command_output" }, "tc-r1");
    expect(r1.details.ok).toBe(false);
    expect(r1.details.error).toBe("SOURCE_TOOL_CALL_REQUIRED");

    const r2 = await callTool(record, { kind: "observation", source_tool_call_id: "does-not-exist" }, "tc-r2");
    expect(r2.details.ok).toBe(false);
    expect(r2.details.error).toBe("TOOL_CALL_NOT_FOUND");

    // Passing a raw snippet/evidence text is ignored: there is no such parameter and no tool call exists.
    const r3 = await callTool(record, { kind: "http", source_tool_call_id: "tc-fake", snippet: "HTTP 200 flag{forged}" }, "tc-r3");
    expect(r3.details.ok).toBe(false);
    expect(r3.details.evidence_ids).toBeUndefined();

    // kind=file with traversal is rejected
    const r4 = await callTool(record, { kind: "file", relative_path: "../../etc/passwd" }, "tc-r4");
    expect(r4.details.ok).toBe(false);
    expect(r4.details.error).toBe("PATH_ESCAPE");

    const listRes = await callTool(list, {});
    expect(listRes.details.ok).toBe(true);
    expect((listRes.details.data as { total: number }).total).toBe(0);
  });

  it("records evidence from a bash call, dedupes, lists/filters, and records file evidence", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env);
    const deps = makeDeps(env, "commander", { challenge, executor: fakeExecutor(env, { stdout: "found flag{abc} here\n" }) });
    const tools = buildTools(deps);
    const bash = tools.find((t) => t.name === "arona_bash")!;
    const record = tools.find((t) => t.name === "arona_record_evidence")!;
    const list = tools.find((t) => t.name === "arona_list_evidence")!;

    const b = await callTool(bash, { command: "cat out" }, "tc-b1");
    const toolCallId = (b.details.data as Record<string, unknown>)["tool_call_id"] as string;
    expect(toolCallId).toBe("tc-b1");
    const e1 = await callTool(record, { kind: "command_output", source_tool_call_id: toolCallId }, "tc-r-e1");
    expect(e1.details.ok).toBe(true);
    expect(e1.details.evidence_ids?.length).toBe(1);
    const evId = e1.details.evidence_ids![0]!;
    // Dedupe returns the same id
    const e2 = await callTool(record, { kind: "command_output", source_tool_call_id: toolCallId }, "tc-r-e2");
    expect(e2.details.evidence_ids).toEqual([evId]);

    // File evidence with explicit existing source tool call
    writeFileSync(join(challenge.workspace.artifacts, "proof.txt"), "proof line\n");
    const f1 = await callTool(record, { kind: "file", relative_path: "artifacts/proof.txt", source_tool_call_id: toolCallId, confidence: "verified" }, "tc-r-f1");
    expect(f1.details.ok).toBe(true);
    expect(f1.details.evidence_ids?.length).toBe(1);
    expect(f1.details.summary).not.toContain(challenge.workspace.root);

    // File evidence with a bogus explicit source tool call is rejected
    const fBad = await callTool(record, { kind: "file", relative_path: "artifacts/proof.txt", source_tool_call_id: "nope" }, "tc-r-fbad");
    expect(fBad.details.ok).toBe(false);
    expect(fBad.details.error).toBe("TOOL_CALL_NOT_FOUND");

    // File evidence with source_tool_call_id omitted binds the record call itself
    writeFileSync(join(challenge.workspace.artifacts, "proof2.txt"), "proof2\n");
    const f2 = await callTool(record, { kind: "file", relative_path: "artifacts/proof2.txt" }, "tc-r-f2");
    expect(f2.details.ok).toBe(true);
    const tcSelf = env.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get("tc-r-f2") as Record<string, unknown> | undefined;
    expect(tcSelf?.["tool_name"]).toBe("arona_record_evidence");

    // List all / filter / limit
    const all = await callTool(list, {}, "tc-l-all");
    expect(all.details.ok).toBe(true);
    expect((all.details.data as { total: number }).total).toBe(3);
    const filesOnly = await callTool(list, { kind: "file" }, "tc-l-file");
    expect((filesOnly.details.data as { records: Array<{ kind: string }> }).records.every((r) => r.kind === "file")).toBe(true);
    expect((filesOnly.details.data as { matching: number }).matching).toBe(2);
    const limited = await callTool(list, { limit: 1 }, "tc-l-lim");
    expect((limited.details.data as { count: number }).count).toBe(1);
    // No absolute paths in list output
    expect(filesOnly.text).not.toContain(challenge.workspace.root);
    expect(filesOnly.text).not.toContain(env.stateDir);
  });
});

describe("arona_submit_flag / arona_task_status / arona_task_finish / delegate", () => {
  let env: TestEnv | undefined;
  afterEach(() => {
    env?.cleanup();
    env = undefined;
  });

  it("submit gate is called with the correct args, never echoes candidate, masks hash", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env);
    let callArgs: { challengeId: string; uniqueCode: string; input: SubmitFlagInput; ctxDeadline: number | undefined } | undefined;
    const submission: SubmissionGate = {
      submit: async (challengeId, uniqueCode, input, ctx) => {
        callArgs = { challengeId, uniqueCode, input, ctxDeadline: ctx.deadlineMs };
        return {
          receipt: {
            id: "sub-1",
            challengeId,
            candidateHash: sha256Hex(`${challengeId}\0${input.candidate}`),
            evidenceIds: input.evidenceIds,
            requestId: "req-1",
            responseJson: { ok: true },
            inferredResult: "accepted",
            createdAt: new Date().toISOString(),
          },
          message: `accepted candidate ${input.candidate} (evidence ok)`,
        };
      },
    };
    const deps = makeDeps(env, "commander", { challenge, submission });
    const submit = buildTools(deps).find((t) => t.name === "arona_submit_flag")!;
    const candidate = "flag{super-secret-candidate-123}";
    const r = await callTool(submit, { candidate, evidence_ids: ["ev-a", "ev-b"], rationale: "proof", confirmed_by_verifier: true }, "tc-sub");

    expect(callArgs).toBeDefined();
    expect(callArgs!.challengeId).toBe(challenge.challengeId);
    expect(callArgs!.uniqueCode).toBe(challenge.challenge.uniqueCode);
    expect(callArgs!.input).toEqual({ candidate, evidenceIds: ["ev-a", "ev-b"], rationale: "proof", confirmedByVerifier: true });
    expect(callArgs!.ctxDeadline).toBe(challenge.deadlineMs);

    expect(r.details.ok).toBe(true);
    expect(r.details.evidence_ids).toEqual(["ev-a", "ev-b"]);
    // Candidate never echoed, including when the gate message contains it
    expect(r.text).not.toContain(candidate);
    expect(r.text).not.toContain("flag{");
    const data = r.details.data as Record<string, unknown>;
    expect(String(data["candidate_hash_prefix"]).length).toBe(16);
    expect(data["inferred_result"]).toBe("accepted");
    expect(String(data["message"])).toContain("[REDACTED]");
  });

  it("submit rejects invalid candidate / missing evidence / missing rationale", async () => {
    env = makeEnv();
    const deps = makeDeps(env, "commander", {
      submission: { submit: async () => { throw new Error("must not be called"); } },
    });
    const submit = buildTools(deps).find((t) => t.name === "arona_submit_flag")!;
    const cases: Array<[unknown, string]> = [
      [{ candidate: "", evidence_ids: ["ev"], rationale: "r" }, "INVALID_CANDIDATE"],
      [{ candidate: "a\u0000b", evidence_ids: ["ev"], rationale: "r" }, "INVALID_CANDIDATE"],
      [{ candidate: "flag{x}", evidence_ids: [], rationale: "r" }, "EVIDENCE_REQUIRED"],
      [{ candidate: "flag{x}", evidence_ids: ["ev"], rationale: "" }, "RATIONALE_REQUIRED"],
    ];
    for (const [params, code] of cases) {
      const r = await callTool(submit, params, "tc-bad");
      expect(r.details.ok).toBe(false);
      expect(r.details.error).toBe(code);
    }
  });

  it("submit reports gate rejections/exceptions as ok:false without echoing candidate", async () => {
    env = makeEnv();
    const candidate = "flag{rejected-candidate-xyz}";
    const deps = makeDeps(env, "commander", {
      submission: {
        submit: async () => {
          const err = new Error(`gate rejected candidate ${candidate}`) as Error & { kind: string };
          err.kind = "submission_gate";
          throw err;
        },
      },
    });
    const submit = buildTools(deps).find((t) => t.name === "arona_submit_flag")!;
    const r = await callTool(submit, { candidate, evidence_ids: ["ev-1"], rationale: "r" }, "tc-sub-rej");
    expect(r.details.ok).toBe(false);
    expect(r.text).not.toContain(candidate);
    expect(r.details.summary).toContain("submission_gate");
    expect((r.details.data as Record<string, unknown>)["inferred_result"]).toBe("gate_rejected");
  });

  it("task_status includes status, deadline, evidence/submission counts and challenge metadata", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env, { deadlineMs: Date.now() + 123_456 });
    const submission: SubmissionGate = {
      submit: async (challengeId, uniqueCode, input) => ({
        receipt: {
          id: "sub-1", challengeId, candidateHash: "abc", evidenceIds: input.evidenceIds, requestId: "req",
          responseJson: {}, inferredResult: "rejected", createdAt: new Date().toISOString(),
        },
        message: "rejected",
      }),
    };
    const deps = makeDeps(env, "commander", {
      challenge,
      submission,
      getStatus: () => ({ status: "active", flagsAccepted: 0, flagsSubmitted: 1, turns: 3, remainingMs: 100_000 }),
    });
    const tools = buildTools(deps);
    // insert an evidence row via service and a submission row in the DB ledger
    deps.evidence.bindToolCall({ challengeId: challenge.challengeId, toolCallId: "tc-x", toolName: "arona_bash", snippet: "out", sha256: sha256Hex("out") });
    deps.evidence.recordFromToolCall({ challengeId: challenge.challengeId, toolCallId: "tc-x", kind: "observation", confidence: "observed" });
    env.db.claimSubmission({
      id: "sub-row-1",
      challenge_id: challenge.challengeId,
      candidate_hash: sha256Hex("candidate"),
      evidence_ids_json: "[]",
      request_id: "req-1",
      response_json: "{}",
      inferred_result: "rejected",
      rationale: "r",
      created_at: new Date().toISOString(),
    });
    await callTool(tools.find((t) => t.name === "arona_submit_flag")!, { candidate: "flag{a}", evidence_ids: ["ev-1"], rationale: "r" }, "tc-s");

    const status = await callTool(tools.find((t) => t.name === "arona_task_status")!, {}, "tc-st");
    expect(status.details.ok).toBe(true);
    const data = status.details.data as Record<string, any>;
    expect(data.status).toBe("active");
    expect(data.remaining_ms).toBeGreaterThan(0);
    expect(data.remaining_ms).toBeLessThanOrEqual(123_456);
    expect(data.flags_submitted).toBe(1);
    expect(data.turns).toBe(3);
    expect(data.evidence_count).toBe(1);
    expect(data.submissions.total).toBe(1);
    expect(data.submissions.by_inferred_result.rejected).toBe(1);
    // No candidate hash stored in submissions table listing (only inferred result exposed)
    expect(status.text).not.toContain("candidate_hash");
    // Challenge metadata
    expect(data.challenge.unique_code).toBe(challenge.challenge.uniqueCode);
    expect(data.challenge.name).toBe("Unit Test Challenge");
    expect(data.challenge.description).toContain("unit-test challenge");
    expect(data.challenge.addresses).toContain("http://127.0.0.1:1");
    expect(data.challenge.flags_total).toBe(1);
    // Specialist also gets task_status
    const specStatus = await callTool(buildTools(makeDeps(env, "specialist", { challenge, getStatus: deps.getStatus })).find((t) => t.name === "arona_task_status")!, {}, "tc-st-s");
    expect(specStatus.details.ok).toBe(true);
  });

  it("task_finish invokes onFinish and rejects non-commander or bad status", async () => {
    env = makeEnv();
    let finished: unknown;
    // All expected flags accepted (flags_total unknown -> conservative accept): the basic
    // hook/validation path. Multi-flag validation is covered in the dedicated tests below.
    const challenge = makeChallengeContext(env, { flagsTotal: null });
    const deps = makeDeps(env, "commander", { challenge, onFinish: (x) => (finished = x), getStatus: () => ({ status: "active", flagsAccepted: 1, flagsSubmitted: 1, turns: 1, remainingMs: 1000 }) });
    const finish = buildTools(deps).find((t) => t.name === "arona_task_finish")!;
    const r = await callTool(finish, { status: "completed", summary: `done ${TEST_PROMPT_TOKEN}` }, "tc-fin");
    expect(r.details.ok).toBe(true);
    expect((r.details.data as Record<string, unknown>)["finished"]).toBe(true);
    expect(finished).toEqual({ status: "completed", summary: "done [REDACTED]" });
    expect(r.text).not.toContain(TEST_PROMPT_TOKEN);

    const bad = await callTool(finish, { status: "weird", summary: "x" }, "tc-fin2");
    expect(bad.details.ok).toBe(false);

    const specFinish = buildTools(makeDeps(env, "specialist", { onFinish: () => {} })).find((t) => t.name === "arona_task_finish");
    expect(specFinish).toBeUndefined();
  });

  it("task_finish rejects completed while flags remain (INCOMPLETE_FLAGS) and allows partial/budget_exhausted", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env, { flagsTotal: 4 });
    let acceptedCalls = 0;
    let finished: unknown;
    const deps = makeDeps(env, "commander", {
      challenge,
      onFinish: (x) => {
        acceptedCalls += 1;
        finished = x;
      },
      getStatus: () => ({ status: "active", flagsAccepted: 2, flagsSubmitted: 2, turns: 5, remainingMs: 10_000, flagsTotal: 4 }),
    });
    const finish = buildTools(deps).find((t) => t.name === "arona_task_finish")!;

    // 2 of 4 accepted: completed must be refused and must NOT stop the loop.
    const rejected = await callTool(finish, { status: "completed", summary: "done early" }, "tc-fin-early");
    expect(rejected.details.ok).toBe(false);
    expect(rejected.isError).toBe(true);
    expect(rejected.details.error).toBe("INCOMPLETE_FLAGS");
    expect(acceptedCalls).toBe(0);
    const rdata = rejected.details.data as Record<string, unknown>;
    expect(rdata["flags_accepted"]).toBe(2);
    expect(rdata["flags_total"]).toBe(4);
    expect(rdata["flags_remaining"]).toBe(2);
    expect(rdata["finished"]).toBe(false);
    expect(rejected.details.summary).toMatch(/2 of 4 flag/i);

    // Explicit partial handoff is always accepted (and reported with progress).
    const partial = await callTool(finish, { status: "partial", summary: "two flags left; see plan.md" }, "tc-fin-partial");
    expect(partial.details.ok).toBe(true);
    expect(acceptedCalls).toBe(1);
    expect(finished).toEqual({ status: "partial", summary: "two flags left; see plan.md" });
    expect((partial.details.data as Record<string, unknown>)["flags_remaining"]).toBe(2);

    // budget_exhausted / failed always allowed with progress fields.
    const exhausted = await callTool(finish, { status: "budget_exhausted", summary: "time up" }, "tc-fin-be");
    expect(exhausted.details.ok).toBe(true);
    expect(acceptedCalls).toBe(2);
  });

  it("task_finish accepts completed when all flags accepted or total unknown", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env, { flagsTotal: 2 });
    let finished: unknown;
    const deps = makeDeps(env, "commander", {
      challenge,
      onFinish: (x) => (finished = x),
      getStatus: () => ({ status: "active", flagsAccepted: 2, flagsSubmitted: 2, turns: 5, remainingMs: 10_000, flagsTotal: 2 }),
    });
    const finish = buildTools(deps).find((t) => t.name === "arona_task_finish")!;
    const ok = await callTool(finish, { status: "completed", summary: "both confirmed" }, "tc-fin-all");
    expect(ok.details.ok).toBe(true);
    expect(finished).toEqual({ status: "completed", summary: "both confirmed" });
    expect((ok.details.data as Record<string, unknown>)["flags_remaining"]).toBe(0);

    // Unknown total: conservative accept (no way to prove incompleteness).
    const unknownDeps = makeDeps(env, "commander", {
      challenge: makeChallengeContext(env, { flagsTotal: null }),
      onFinish: () => {},
      getStatus: () => ({ status: "active", flagsAccepted: 1, flagsSubmitted: 1, turns: 1, remainingMs: 1000 }),
    });
    const unknownFinish = buildTools(unknownDeps).find((t) => t.name === "arona_task_finish")!;
    const r = await callTool(unknownFinish, { status: "completed", summary: "done" }, "tc-fin-unk");
    expect(r.details.ok).toBe(true);
  });

  it("task_status reports flags_remaining and does not claim completion for partial flags", async () => {
    env = makeEnv();
    const challenge = makeChallengeContext(env, { flagsTotal: 4, flagsCorrect: 2 });
    // Simulate a stale local COMPLETED row with only 2/4 flags accepted (the old misreport case).
    env.db.updateChallengeStatus(env.services.runId, challenge.challenge.uniqueCode, "COMPLETED");
    const deps = makeDeps(env, "commander", {
      challenge,
      getStatus: () => ({ status: "active", flagsAccepted: 2, flagsSubmitted: 2, turns: 3, remainingMs: 50_000, flagsTotal: 4 }),
    });
    const status = await callTool(buildTools(deps).find((t) => t.name === "arona_task_status")!, {}, "tc-st-partial");
    const data = status.details.data as Record<string, any>;
    expect(data.flags_remaining).toBe(2);
    expect(data.flags_total).toBe(4);
    expect(data.flags_accepted_total).toBe(2);
    expect(data.challenge.is_completed).toBe(false);
    expect(data.challenge.flags_remaining).toBe(2);
    expect(status.details.summary).toContain("flags=2/4 remaining=2 completed=false");

    // Once all flags are accepted, is_completed becomes true.
    const fullDeps = makeDeps(env, "commander", {
      challenge: makeChallengeContext(env, { flagsTotal: 4, flagsCorrect: 4 }),
      getStatus: () => ({ status: "active", flagsAccepted: 4, flagsSubmitted: 4, turns: 3, remainingMs: 50_000, flagsTotal: 4 }),
    });
    const full = await callTool(buildTools(fullDeps).find((t) => t.name === "arona_task_status")!, {}, "tc-st-full");
    const fullData = full.details.data as Record<string, any>;
    expect(fullData.flags_remaining).toBe(0);
    expect(fullData.challenge.is_completed).toBe(true);
  });

  it("delegate enqueues and delegate_wait waits with clamped timeout; specialist lacks both", async () => {
    env = makeEnv();
    let enqueued: unknown;
    let waited: { jobId: string; timeoutMs: number | undefined; signal: AbortSignal | undefined } | undefined;
    const delegate: DelegateManager = {
      enqueue: async (input) => {
        enqueued = input;
        return { jobId: "job-7", status: "queued" };
      },
      wait: async (jobId, timeoutMs, signal) => {
        waited = { jobId, timeoutMs, signal };
        return { jobId, status: "done", summary: "found thing", evidenceIds: ["ev-9"], result: { x: 1 } };
      },
    };
    const deps = makeDeps(env, "commander", { delegate });
    const tools = buildTools(deps);
    const enq = await callTool(tools.find((t) => t.name === "arona_delegate")!, { role: "web", task: "scan", context_hint: "hint" }, "tc-del");
    expect(enq.details.ok).toBe(true);
    expect(enqueued).toEqual({ role: "web", task: "scan", contextHint: "hint" });
    expect((enq.details.data as Record<string, unknown>)["job_id"]).toBe("job-7");

    const badRole = await callTool(tools.find((t) => t.name === "arona_delegate")!, { role: "commander", task: "x" }, "tc-del2");
    expect(badRole.details.ok).toBe(false);

    const controller = new AbortController();
    const w = await callTool(tools.find((t) => t.name === "arona_delegate_wait")!, { job_id: "job-7", timeout_s: 9999 }, "tc-wait", controller.signal);
    expect(waited?.jobId).toBe("job-7");
    expect(waited?.timeoutMs).toBeLessThanOrEqual(300_000);
    expect(waited?.signal).toBe(controller.signal);
    expect(w.details.ok).toBe(true);
    expect(w.details.evidence_ids).toEqual(["ev-9"]);
    expect((w.details.data as Record<string, unknown>)["status"]).toBe("done");

    // no delegate manager configured => structured rejection
    const noDel = buildTools(makeDeps(env, "commander"));
    const rNo = await callTool(noDel.find((t) => t.name === "arona_delegate")!, { role: "web", task: "x" }, "tc-del3");
    expect(rNo.details.ok).toBe(false);
    expect(rNo.details.error).toBe("DELEGATE_UNAVAILABLE");
  });
});

describe("toolResultJson", () => {
  it("bounds output at ~16 KiB and remains valid JSON", () => {
    const big: AronaToolResult = { ok: true, summary: "S".repeat(100_000), data: { blob: "D".repeat(100_000) } };
    const s = toolResultJson(big);
    expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const parsed = JSON.parse(s) as AronaToolResult;
    expect(parsed.ok).toBe(true);
    expect(typeof parsed.summary).toBe("string");
    const small: AronaToolResult = { ok: false, summary: "tiny", error: "E" };
    expect(JSON.parse(toolResultJson(small))).toEqual(small);
  });
});
