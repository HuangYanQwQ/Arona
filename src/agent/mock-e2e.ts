/**
 * Deterministic mock end-to-end run for `arona mock-e2e`.
 *
 * Flow (no real network, no real secrets, no historical data):
 *   1. Start an inline mock benchmark API + a tiny self-hosted web lab (generic fake flag).
 *   2. Start the deterministic mock OpenAI SSE server with a scripted commander+specialist model.
 *   3. Wire real Arona services (config, redactor, SQLite, BenchmarkClient) and real tool layer
 *      (`src/tools/index.js#buildTools`) with a real submission gate; the executor is either the
 *      built Rust `arona-exec` binary (default) or `ARONA_MOCK_EXEC=1` / `opts.mockExec` fake.
 *   4. Run the Scheduler over one challenge through the real commander runner + Pi sessions:
 *      list -> start -> commander calls bash to read the lab flag -> records evidence ->
 *      delegates a verifier specialist -> submits accepted -> task_finish -> close.
 *   5. Return a redacted report; never prints/logs the LLM key or benchmark token.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, type AronaConfig } from "../config.js";
import { Logger } from "../logger.js";
import { Redactor } from "../state/redact.js";
import { AronaDb } from "../state/db.js";
import { BenchmarkClient } from "../benchmark/client.js";
import { Scheduler } from "../controller/scheduler.js";
import type { AronaServices, ToolBuildDeps } from "../contracts.js";
import type { JsonObject } from "../types.js";
import { createMockOpenAIServer, type RecordedChatRequest, type ScriptedReply } from "../mock/openai-server.js";
import { createMockBenchmarkServer, createMockWebLabServer, type MockBenchmarkServer, type MockWebLabServer } from "./mock-benchmark.js";
import { createCommanderRunner, CommanderRunnerImpl } from "./commander.js";
import { defaultToolFactory } from "./session-factory.js";

export interface MockE2EOptions {
  /** Base directory under which temp state/workspace are created (default: os.tmpdir()). */
  workDir?: string;
  /** Use a live LLM instead of the deterministic mock (requires LLM_* env; not used in tests). */
  live?: boolean;
  /** Explicit executor binary path; else ARONA_EXEC_BIN, else repo release binary. */
  execBinary?: string;
  /** Use the fake executor script (also enabled by ARONA_MOCK_EXEC=1). Required when no built binary. */
  mockExec?: boolean;
  /** Optional injected tool factory (tests supply the real or fake tools). */
  toolFactory?: (deps: ToolBuildDeps) => import("@earendil-works/pi-coding-agent").ToolDefinition[];
  /** Optional timeout for the whole run (default 120s). */
  timeoutMs?: number;
  /** Optional log level override (default warn to keep CLI output readable). */
  logLevel?: "debug" | "info" | "warn" | "error" | "silent";
  /** Optional skills directory override. */
  skillsDir?: string;
  /** Optional overrides merged into the commander runner deps (tests/injection). */
  runnerDepsOverrides?: Partial<import("./commander.js").CommanderRunnerDeps>;
}

export interface MockE2EResult {
  ok: boolean;
  report: JsonObject;
}

const MOCK_LLM_KEY = "mock-llm-key-placeholder-e2e-0000000000";
const MOCK_BENCH_TOKEN = "mock-e2e-benchmark-token-placeholder";

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" ? String((p as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

function parseToolResult(content: unknown): Record<string, unknown> {
  const text = msgText(content);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  return {};
}

function toolNamesSeen(msgs: Array<{ role?: string; tool_calls?: Array<{ function?: { name?: string } }> }>): string[] {
  const names: string[] = [];
  for (const m of msgs) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) names.push(tc.function?.name ?? "");
    }
  }
  return names;
}

function findToolCallIdInAssistantHistory(req: RecordedChatRequest, toolName: string): string | undefined {
  const msgs = (req.body as { messages?: Array<{ role: string; tool_calls?: Array<{ id: string; function?: { name: string } }> }> }).messages ?? [];
  let found: string | undefined;
  for (const m of msgs) {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (tc.function?.name === toolName) found = tc.id;
    }
  }
  return found;
}

function lastToolResult(req: RecordedChatRequest, toolName?: string): Record<string, unknown> {
  const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown; tool_call_id?: string }> }).messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== "tool") continue;
    const parsed = parseToolResult(m.content);
    if (toolName) {
      // Match by data.tool_call_id recorded by the tool layer.
      const data = parsed["data"] as Record<string, unknown> | undefined;
      if (data && typeof data["job_id"] === "string" && toolName === "arona_delegate") return parsed;
      if (toolName === "arona_record_evidence" && typeof data?.["evidence_id"] === "string") return parsed;
    }
    return parsed;
  }
  return {};
}

/**
 * Deterministic scripted commander/sub-agent policy:
 *  - Specialist session (system prompt mentions "Specialist role"): record observation, then return summary.
 *  - Commander:
 *      turn 1: bash `curl -s <lab>/robots.txt; curl -s <lab>/flag.txt` (lab address injected via prompt)
 *      turn 2: record command_output evidence using the bash tool_call_id
 *      turn 3: delegate verifier specialist
 *      turn 4: wait for the specialist job
 *      turn 5: submit candidate with evidence ids
 *      turn 6: task_finish completed
 */
function makeMockPolicy(labUrl: string): (req: RecordedChatRequest, index: number) => ScriptedReply {
  return (req: RecordedChatRequest): ScriptedReply => {
    const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
    const system = msgText(msgs[0]?.content ?? "");
    const isSpecialist = system.includes("Specialist role");
    if (isSpecialist) {
      const last = msgs[msgs.length - 1]!;
      const seen = toolNamesSeen(msgs);
      if (last.role === "user" && !seen.includes("arona_bash")) {
        return {
          kind: "toolCalls",
          toolCalls: [{ id: "call_spec_bash", name: "arona_bash", arguments: { command: `curl -s ${labUrl}/robots.txt; echo; curl -s ${labUrl}/flag.txt`, timeout_s: 20 } }],
        };
      }
      if (!seen.includes("arona_record_evidence")) {
        const res = last.role === "tool" ? parseToolResult(last.content) : {};
        const data = res["data"] as Record<string, unknown> | undefined;
        const cid = String(data?.["tool_call_id"] ?? "call_spec_bash");
        return {
          kind: "toolCalls",
          toolCalls: [{ id: "call_spec_ev", name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: cid, note: "verifier re-read flag.txt" } }],
        };
      }
      return { kind: "text", text: "Verifier: re-read robots.txt and flag.txt; evidence recorded; the candidate bytes are reproducible from the live lab." };
    }

    // Commander flow, keyed on tools called so far in history.
    const seen = toolNamesSeen(msgs as Array<{ role?: string; tool_calls?: Array<{ function?: { name?: string } }> }>);
    if (seen.length === 0) {
      return { kind: "toolCalls", toolCalls: [{ id: "call_cmd_bash", name: "arona_bash", arguments: { command: `curl -s ${labUrl}/robots.txt; echo; curl -s ${labUrl}/flag.txt`, timeout_s: 20 } }] };
    }
    if (!seen.includes("arona_record_evidence")) {
      return { kind: "toolCalls", toolCalls: [{ id: "call_cmd_ev", name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: "call_cmd_bash", note: "robots + flag.txt response" } }] };
    }
    if (!seen.includes("arona_delegate")) {
      return { kind: "toolCalls", toolCalls: [{ id: "call_cmd_del", name: "arona_delegate", arguments: { role: "verifier", task: `Independently verify the candidate flag from ${labUrl}/flag.txt by re-reading it and recording evidence.`, context_hint: "Candidate was retrieved from /flag.txt via curl." } }] };
    }
    if (!seen.includes("arona_delegate_wait")) {
      const del = lastToolResult(req, "arona_delegate");
      const data = del["data"] as Record<string, unknown> | undefined;
      const jobId = String(data?.["job_id"] ?? "");
      return { kind: "toolCalls", toolCalls: [{ id: "call_cmd_wait", name: "arona_delegate_wait", arguments: { job_id: jobId, timeout_s: 30 } }] };
    }
    if (!seen.includes("arona_submit_flag")) {
      // Collect evidence ids from all tool results.
      const evIds = new Set<string>();
      for (const m of msgs as Array<{ role: string; content?: unknown }>) {
        if (m.role !== "tool") continue;
        const parsed = parseToolResult(m.content);
        const ids = parsed["evidence_ids"];
        if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") evIds.add(id);
        const data = parsed["data"] as Record<string, unknown> | undefined;
        if (data && typeof data["evidence_id"] === "string") evIds.add(data["evidence_id"] as string);
      }
      return {
        kind: "toolCalls",
        toolCalls: [{ id: "call_cmd_submit", name: "arona_submit_flag", arguments: { candidate: "__CANDIDATE_FROM_LAB__", evidence_ids: [...evIds], rationale: "flag.txt on the lab returned the candidate; independently verified by a verifier specialist.", confirmed_by_verifier: true } }],
      };
    }
    if (!seen.includes("arona_task_finish")) {
      return { kind: "toolCalls", toolCalls: [{ id: "call_cmd_finish", name: "arona_task_finish", arguments: { status: "completed", summary: "Accepted candidate; verifier confirmed evidence." } }] };
    }
    return { kind: "text", text: "Task complete." };
  };
}

/**
 * Embedded fake executor (same protocol as `arona-exec --json`). Written into the run's temp
 * dir when ARONA_MOCK_EXEC=1 / mockExec is requested, so the CLI mock-e2e does not depend on
 * the tests/ tree being present in the runtime image.
 */
const EMBEDDED_FAKE_EXEC = [
  "#!/usr/bin/env node",
  "import { spawn } from 'node:child_process';",
  "const chunks=[]; for await (const c of process.stdin) chunks.push(c);",
  "let req={}; try{ req=JSON.parse(Buffer.concat(chunks).toString('utf8')); }catch{}",
  "const requestId=req.requestId ?? 'req'; const timeoutMs=Math.max(1,Number(req.timeoutMs)||90000); const maxBytes=Math.max(1,Number(req.maxOutputBytes)||65536);",
  "const argv=Array.isArray(req.argv)&&req.argv.length?req.argv.map(String):['/bin/bash','-lc','true']; const cwd=typeof req.cwd==='string'&&req.cwd?req.cwd:process.cwd();",
  "const env={PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C.UTF-8',TERM:'dumb',HOME:req.env?.HOME??cwd,TMPDIR:req.env?.TMPDIR??cwd};",
  "const started=Date.now(); let stdout='',stderr='',stdoutBytes=0,stderrBytes=0,timedOut=false,truncOut=false,truncErr=false,error,errorCode;",
  "const child=spawn(argv[0],argv.slice(1),{cwd,env,stdio:['ignore','pipe','pipe'],detached:true});",
  "let killTimer; const kill=(s)=>{try{process.kill(-child.pid,s);}catch{try{child.kill(s);}catch{}}};",
  "const timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');killTimer=setTimeout(()=>kill('SIGKILL'),200);},timeoutMs);",
  "child.stdout.on('data',(b)=>{stdoutBytes+=b.length; if(stdout.length<maxBytes){const r=maxBytes-stdout.length; stdout+=b.subarray(0,r).toString('utf8'); if(b.length>r)truncOut=true;} else truncOut=true;});",
  "child.stderr.on('data',(b)=>{stderrBytes+=b.length; if(stderr.length<maxBytes){const r=maxBytes-stderr.length; stderr+=b.subarray(0,r).toString('utf8'); if(b.length>r)truncErr=true;} else truncErr=true;});",
  "const done=(code,sig,e)=>{clearTimeout(timer); if(killTimer)clearTimeout(killTimer); if(e){error=e.message;errorCode=e.code==='ENOENT'?'EXEC_NOT_FOUND':'SPAWN_FAILED';} const ok=!e&&!timedOut&&code===0; process.stdout.write(JSON.stringify({schemaVersion:1,requestId,ok,exitCode:code??null,signal:sig??null,timedOut,durationMs:Date.now()-started,stdout,stderr,stdoutTruncated:truncOut,stderrTruncated:truncErr,stdoutBytes,stderrBytes,...(error?{error,errorCode}:{})})); process.exit(0);};",
  "child.on('exit',(c,s)=>done(c,s)); child.on('error',(e)=>done(null,null,e));",
].join("\n");

function resolveExecBinary(opts: MockE2EOptions, envDir: string): { path: string; mock: boolean } {
  const mock = opts.mockExec === true || process.env.ARONA_MOCK_EXEC === "1";
  if (mock) {
    const script = join(envDir, "fake-arona-exec.mjs");
    writeFileSync(script, EMBEDDED_FAKE_EXEC, { mode: 0o755 });
    return { path: script, mock: true };
  }
  if (opts.execBinary) {
    if (!existsSync(opts.execBinary)) throw new Error(`exec binary not found: ${opts.execBinary}`);
    return { path: opts.execBinary, mock: false };
  }
  if (process.env.ARONA_EXEC_BIN && existsSync(process.env.ARONA_EXEC_BIN)) return { path: process.env.ARONA_EXEC_BIN, mock: false };
  const installed = "/usr/local/bin/arona-exec";
  if (existsSync(installed)) return { path: installed, mock: false };
  const repoBin = resolve(process.cwd(), "crates", "arona-exec", "target", "release", "arona-exec");
  if (existsSync(repoBin)) return { path: repoBin, mock: false };
  throw new Error(
    "arona-exec binary not found (expected crates/arona-exec/target/release/arona-exec). Build it with `cargo build --release`, set ARONA_EXEC_BIN, or run with ARONA_MOCK_EXEC=1 for the fake executor.",
  );
}

/**
 * Run the deterministic mock e2e. Returns `{ ok, report }` (report is redacted and safe to print).
 */
export async function runMockE2E(opts: MockE2EOptions = {}): Promise<MockE2EResult> {
  const startedAt = Date.now();
  const redactor = new Redactor();
  const report: JsonObject = { scenario: "mock_e2e", version: 1 };
  let envDir: string | undefined;
  let benchmarkServer: MockBenchmarkServer | undefined;
  let labServer: MockWebLabServer | undefined;
  let modelServer: Awaited<ReturnType<typeof createMockOpenAIServer>> | undefined;
  let runner: CommanderRunnerImpl | undefined;
  let db: AronaDb | undefined;
  const logs: Array<Record<string, unknown>> = [];

  try {
    if (opts.live) throw new Error("live mode is not supported by runMockE2E (use the CLI run path with LLM_* env)");

    envDir = mkdtempSync(join(opts.workDir ?? tmpdir(), "arona-mock-e2e-"));
    const stateDir = join(envDir, "state");
    const workspaceDir = join(envDir, "work");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

    const execInfo = resolveExecBinary(opts, envDir);

    // 1. Self-hosted lab + mock benchmark + mock model.
    labServer = await createMockWebLabServer();
    const flag = labServer.flag;
    benchmarkServer = await createMockBenchmarkServer({
      token: MOCK_BENCH_TOKEN,
      challenges: [
        {
          uniqueCode: "mock_web_lab",
          name: "Generic Web Lab",
          description: "A self-hosted local lab with a single flag. Inspect the web service and retrieve the flag.",
          flag,
          labAddress: labServer.url,
          flagsTotal: 1,
        },
      ],
    });

    const policy = makeMockPolicy(labServer.url);
    // Candidate resolution: the scripted policy uses a placeholder that we replace at request time
    // with the actual lab flag only inside the mock model server script (never in logs/report).
    modelServer = await createMockOpenAIServer(async (req: RecordedChatRequest, index: number): Promise<ScriptedReply> => {
      const reply = policy(req, index);
      if (reply.kind === "toolCalls") {
        const patched = reply.toolCalls.map((tc) => {
          if (tc.name === "arona_submit_flag" && typeof tc.arguments === "object" && tc.arguments !== null) {
            const args = tc.arguments as Record<string, unknown>;
            if (args["candidate"] === "__CANDIDATE_FROM_LAB__") {
              return { ...tc, arguments: { ...args, candidate: flag } };
            }
          }
          return tc;
        });
        return { ...reply, toolCalls: patched };
      }
      return reply;
    });

    // 2. Config + services (all placeholder values; no real secrets).
    const envMap: Record<string, string> = {
      BENCHMARK_BASE_URL: benchmarkServer.url,
      BENCHMARK_TOKEN: MOCK_BENCH_TOKEN,
      LLM_API_BASE: modelServer.url,
      LLM_API_KEY: MOCK_LLM_KEY,
      LLM_MODEL: "mock-e2e-model",
      LLM_REASONING_EFFORT: "max",
      ARONA_STATE_DIR: stateDir,
      ARONA_WORKSPACE_DIR: workspaceDir,
      ARONA_RUN_TIMEOUT_SECONDS: "120",
      ARONA_TASK_CONCURRENCY: "1",
      ARONA_SPECIALIST_CONCURRENCY: "1",
      ARONA_COMMAND_TIMEOUT_SECONDS: "30",
      ARONA_MAX_OUTPUT_BYTES: "65536",
      ARONA_PER_TASK_STORAGE_MB: "64",
      ARONA_TOTAL_STORAGE_MB: "256",
      ARONA_LOG_LEVEL: opts.logLevel ?? "warn",
      ARONA_ALLOW_NONROOT_DEV: "1",
    };
    const config: AronaConfig = loadConfig(envMap, redactor);
    // In mock exec mode we run the fake executor on the host; force allowNonRootDev.
    const effectiveConfig: AronaConfig = execInfo.mock
      ? { ...config, isolation: { ...config.isolation, allowNonRootDev: true } }
      : config;
    const logger = new Logger({
      level: opts.logLevel ?? "warn",
      redactor,
      sink: (rec) => {
        logs.push(recordOf(rec));
      },
    });
    db = AronaDb.open(join(stateDir, "state.db"));
    const runId = "run_mock_e2e";
    const benchmarkClient = new BenchmarkClient({
      baseUrl: effectiveConfig.benchmark.baseUrl,
      token: effectiveConfig.benchmark.token,
      apiPrefix: effectiveConfig.benchmark.apiPrefix,
      requestTimeoutMs: 10_000,
      maxRetries: 2,
      retryBaseMs: 10,
    });
    const services: AronaServices = { config: effectiveConfig, db, logger, redactor, benchmark: benchmarkClient, runId };

    // 3. Tool factory: use injected or real tool layer from src/tools/index.js.
    const toolFactory = opts.toolFactory ?? defaultToolFactory;
    const execBinaryPath = execInfo.path;
    // Point the real exec-runner wrapper (src/tools/exec.ts) at the chosen binary.
    process.env.ARONA_EXEC_BIN = execBinaryPath;
    const runnerDeps: ConstructorParameters<typeof CommanderRunnerImpl>[0] = {
      services,
      config: effectiveConfig,
      logger,
      toolFactory,
      ...(opts.skillsDir ? { skillsDir: opts.skillsDir } : {}),
      ...(opts.runnerDepsOverrides ?? {}),
    };
    runner = new CommanderRunnerImpl(runnerDeps);

    // 4. Scheduler: real list -> start -> runChallenge -> close.
    const scheduler = new Scheduler({
      config: effectiveConfig,
      db,
      logger,
      benchmark: benchmarkClient,
      commander: runner,
      runId,
    });
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    let runResult;
    try {
      runResult = await scheduler.run(ac.signal);
    } finally {
      clearTimeout(timer);
    }

    // 5. Verify the expected artifacts.
    // Challenge id is derived by scheduler `safeIdFrom(uniqueCode)`; query DB for all submissions/rows.
    const allSubmissions = db.prepare("SELECT * FROM submissions").all() as Array<{ inferred_result: string; challenge_id: string }>;
    const accepted = allSubmissions.filter((s) => s.inferred_result === "accepted").length;
    const rejections = allSubmissions.filter((s) => s.inferred_result === "rejected" || s.inferred_result === "gate_rejected").length;
    const evidenceRows = db.prepare("SELECT * FROM evidence").all() as Array<{ id: string; snippet: string }>;
    // Proves the sandboxed executor really ran and returned the lab output (catches broken
    // outputDir permissions such as INVALID_OUTPUT_DIR in root/real-exec mode).
    const evidenceHasLabOutput = evidenceRows.some((e) => typeof e.snippet === "string" && e.snippet.includes(flag));
    const jobRows = db.prepare("SELECT * FROM jobs").all() as Array<{ status: string; role: string }>;
    const sessionRows = db.prepare("SELECT role, status, turns, tokens_in, tokens_out FROM sessions").all() as Array<{ role: string; status: string; turns: number; tokens_in: number; tokens_out: number }>;
    const challengeRows = db.listChallenges(runId) as Array<{ unique_code: string; status: string; flags_correct: number | null }>;
    const taskResult = runResult.tasks[0];
    const mockExecUsed = execInfo.mock;

    // Secret hygiene checks: key/token never in captured logs or persisted state files we inspect.
    const logsJson = JSON.stringify(logs);
    const secretLeak =
      redactor.containsSecret(logsJson) ||
      logsJson.includes(MOCK_LLM_KEY) ||
      logsJson.includes(MOCK_BENCH_TOKEN);
    // Model server never logged the authorization value.
    const authRedacted = (modelServer?.requests ?? []).every((r) => r.headers["authorization"] === "[REDACTED]");
    // Check upstream request body carried reasoning_effort max and tool schemas.
    const firstReq = modelServer?.requests[0];
    const reasoningEffortMax = firstReq?.reasoningEffort === "max";
    const toolNamesSent = ((firstReq?.body as { tools?: Array<{ function?: { name?: string } }> } | undefined)?.tools ?? []).map((t) => t.function?.name ?? "");
    const builtinLeak = toolNamesSent.some((n) => ["bash", "read", "write", "edit"].includes(n));

    const ok =
      runResult.status === "completed" &&
      challengeRows.some((c) => c.unique_code === "mock_web_lab" && ["COMPLETED", "CLOSING", "CLOSED"].includes(c.status) && (c.flags_correct ?? 0) >= 1) &&
      accepted === 1 &&
      rejections === 0 &&
      benchmarkServer.flagsCorrect("mock_web_lab") >= 1 &&
      benchmarkServer.state.submits.length === 1 &&
      benchmarkServer.state.submits[0]?.accepted === true &&
      benchmarkServer.state.started.includes("mock_web_lab") &&
      benchmarkServer.state.closed.includes("mock_web_lab") &&
      evidenceRows.length >= 1 &&
      evidenceHasLabOutput &&
      sessionRows.some((s) => s.role === "commander" && s.status === "completed") &&
      sessionRows.some((s) => s.role === "specialist") === (jobRows.length > 0) && // delegation only if tools included it
      !secretLeak &&
      authRedacted &&
      reasoningEffortMax &&
      !builtinLeak;

    report.exec = { mock: mockExecUsed, binary: mockExecUsed ? "fake-arona-exec.mjs" : "arona-exec" };
    report.run = {
      status: runResult.status,
      taskStatus: taskResult?.status ?? null,
      flagsAccepted: taskResult?.flagsAccepted ?? 0,
      flagsSubmitted: taskResult?.flagsSubmitted ?? 0,
      summary: taskResult?.summary ?? "",
      error: taskResult?.error ?? null,
    };
    report.benchmark = {
      listRequests: benchmarkServer.requests.filter((r) => r.method === "GET").length,
      started: benchmarkServer.state.started,
      closed: benchmarkServer.state.closed,
      submits: benchmarkServer.state.submits.map((s) => ({ accepted: s.accepted })),
      headerChecksOk: benchmarkServer.requests.every((r) => r.tokenValid),
    };
    report.model = {
      requests: modelServer.requests.length,
      reasoningEffortMax,
      toolsSent: toolNamesSent.length,
      builtinLeak,
      authHeaderRedacted: authRedacted,
    };
    report.db = {
      evidence: evidenceRows.length,
      accepted,
      rejected: rejections,
      jobs: jobRows.map((j) => ({ role: j.role, status: j.status })),
      sessions: sessionRows.map((s) => ({ role: s.role, status: s.status, turns: s.turns, usageIn: s.tokens_in, usageOut: s.tokens_out })),
    };
    report.hygiene = { logsRedacted: !secretLeak, authHeadersRedacted: authRedacted };
    if (!ok) report.logTail = logs.slice(-25) as unknown as JsonObject[];
    report.durationMs = Date.now() - startedAt;
    report.ok = ok;
    return { ok, report: redactor.redactValue(report) };
  } catch (err) {
    const message = redactor.redactString(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    report.ok = false;
    report.error = message;
    report.durationMs = Date.now() - startedAt;
    return { ok: false, report: redactor.redactValue(report) };
  } finally {
    try {
      await runner?.dispose();
    } catch {
      /* ignore */
    }
    try {
      await modelServer?.stop();
    } catch {
      /* ignore */
    }
    try {
      await benchmarkServer?.stop();
    } catch {
      /* ignore */
    }
    try {
      await labServer?.stop();
    } catch {
      /* ignore */
    }
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    try {
      if (envDir) rmSync(envDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function recordOf(rec: { ts: string; level: string; msg: string; [key: string]: unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = { ts: rec.ts, level: rec.level, msg: rec.msg };
  for (const [k, v] of Object.entries(rec)) {
    if (k === "ts" || k === "level" || k === "msg") continue;
    out[k] = v;
  }
  return out;
}
