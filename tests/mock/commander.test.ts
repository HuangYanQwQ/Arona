/**
 * Commander mock tests: real Pi AgentSession + deterministic mock OpenAI SSE server +
 * fake tool factory (same contract as worker-A's tool layer). Exercises the real loop:
 * tool calls over SSE, evidence DB rows, submission ledger, task_finish, delegation,
 * concurrency, budget abort and cleanup.
 */
import { describe, it, expect, afterEach } from "vitest";
import { existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCommanderRunner, type CommanderRunnerDeps } from "../../src/agent/commander.js";
import { DelegateManagerImpl } from "../../src/agent/delegates.js";
import { createAronaModelRuntime, type AronaModelRuntime } from "../../src/agent/provider.js";
import { createMockOpenAIServer, type MockOpenAIServer, type ScriptedReply, type RecordedChatRequest } from "../../src/mock/openai-server.js";
import { makeTestEnv, makeChallengeContext, type TestEnv } from "../helpers/test-env.js";
import { buildFakeTools, makeFakeToolState, type FakeToolState } from "../helpers/fake-tools.js";
import type { CommanderRunner, ToolBuildDeps, SubmissionGate, EvidenceService } from "../../src/contracts.js";
import type { Logger } from "../../src/logger.js";

interface Cleanup {
  runner?: CommanderRunner;
  server?: MockOpenAIServer;
  env?: TestEnv;
  rt?: AronaModelRuntime;
}
const toClean: Cleanup[] = [];
afterEach(async () => {
  for (const c of toClean.splice(0)) {
    try {
      await c.runner?.dispose?.();
    } catch {
      /* ignore */
    }
    try {
      await c.server?.stop();
    } catch {
      /* ignore */
    }
    try {
      await c.rt?.dispose();
    } catch {
      /* ignore */
    }
    try {
      c.env?.cleanup();
    } catch {
      /* ignore */
    }
  }
});

function toolReply(name: string, args: Record<string, unknown>, id?: string): ScriptedReply {
  return { kind: "toolCalls", toolCalls: [{ ...(id ? { id } : {}), name, arguments: args }] };
}

function parseToolJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function subCtxFor(env: TestEnv, ctx: ReturnType<typeof makeChallengeContext>) {
  return { services: env.services, config: env.config, logger: env.logger, challenge: ctx, binaryPath: "/nonexistent/arona-exec" };
}

type ApiMsg = { role: string; content?: unknown; tool_call_id?: string };
function messageText(m: ApiMsg): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (p && typeof p === "object" ? String((p as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}
function isSpecialistRequest(req: RecordedChatRequest): boolean {
  const msgs = ((req.body as { messages?: ApiMsg[] }).messages ?? []);
  const sys = msgs[0];
  if (sys && messageText(sys).includes("Specialist role")) return true;
  return false;
}
function commanderMessages(req: RecordedChatRequest): ApiMsg[] {
  return (req.body as { messages?: ApiMsg[] }).messages ?? [];
}

/** Build a runner deps object wired to the fake tool factory + injected subsystem stubs. */
function makeRunnerDeps(env: TestEnv, rt: AronaModelRuntime, state: FakeToolState, overrides: Partial<CommanderRunnerDeps> = {}): CommanderRunnerDeps {
  let submitOutcome: "accepted" | "rejected" | "gate_rejected" | "auth_error" | "ambiguous" = state.submitOutcome ?? "accepted";
  const submissionBase: SubmissionGate = {
    async submit(challengeId, _uniqueCode, input, _ctx) {
      if (state.submitOutcome === "auth_error") {
        const err = new Error("Benchmark auth failed (HTTP 401)");
        err.name = "AuthError";
        throw err;
      }
      const outcome = state.submitOutcome ?? "accepted";
      // Mirror real gate ledger + counters.
      const db = env.db;
      const hash = `hash_${input.candidate}`;
      if (db.getSubmissionByHash(challengeId, hash)) {
        const dupReceipt = { id: "dup", challengeId, candidateHash: hash, evidenceIds: input.evidenceIds, requestId: "req_dup", responseJson: {} as Record<string, never>, inferredResult: "duplicate" as const, createdAt: new Date().toISOString() };
        return { receipt: dupReceipt, message: "duplicate" };
      }
      const inferred = outcome === "rejected" || outcome === "gate_rejected" ? outcome : outcome === "ambiguous" ? "ambiguous" : "accepted";
      db.claimSubmission({
        id: `sub_${Math.random().toString(16).slice(2)}`,
        challenge_id: challengeId,
        candidate_hash: hash,
        evidence_ids_json: JSON.stringify(input.evidenceIds),
        request_id: "req_1",
        response_json: JSON.stringify({ status: inferred }),
        inferred_result: inferred,
        rationale: input.rationale,
        created_at: new Date().toISOString(),
      });
      if (inferred === "accepted") {
        const ch = db.listChallenges(env.services.runId).find((c) => c.status === "ACTIVE" || c.status === "COMPLETED");
        if (ch) db.updateChallengeStatus(env.services.runId, ch.unique_code, ch.status, { flagsCorrect: (ch.flags_correct ?? 0) + 1 });
      }
      return {
        receipt: { id: "sub", challengeId, candidateHash: hash, evidenceIds: input.evidenceIds, requestId: "req_1", responseJson: { status: inferred }, inferredResult: inferred, createdAt: new Date().toISOString() },
        message: `submission ${inferred}`,
      };
    },
  };
  const evidenceStub: EvidenceService = {
    recordCommandOutput: () => {
      throw new Error("unused in fake tools");
    },
    recordFile: () => {
      throw new Error("unused in fake tools");
    },
    recordFromToolCall: () => {
      throw new Error("unused in fake tools");
    },
    bindToolCall: () => {},
    list: () => [],
    get: () => undefined,
  };
  return {
    services: env.services,
    config: env.config,
    logger: env.logger,
    modelRuntime: rt,
    toolFactory: (deps: ToolBuildDeps) => buildFakeTools(deps, state),
    execRunnerFactory: () => ({
      async execute() {
        throw new Error("unused executor");
      },
    }),
    evidenceFactory: async () => evidenceStub,
    submissionFactory: async () => submissionBase,
    storageFactory: async () => ({
      perTaskLimitBytes: 1024,
      totalLimitBytes: 4096,
      reserve() {},
      registerArtifact: () => null,
      usedBytes: () => 0,
      totalUsedBytes: () => 0,
      gc: () => 0,
    }),
    ...overrides,
  };
}

async function setup(script: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>), opts: { state?: FakeToolState; envOverrides?: Record<string, string> } = {}) {
  const server = await createMockOpenAIServer(script);
  const env = makeTestEnv({ modelBaseUrl: server.url, ...(opts.envOverrides ? { envOverrides: opts.envOverrides } : {}) });
  const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
  const state = opts.state ?? makeFakeToolState();
  toClean.push({ server, env, rt });
  return { server, env, rt, state };
}

describe("commander runner (real Pi session + mock SSE model)", () => {
  it("happy path: bash -> record evidence (tool_call_id from result) -> submit accepted -> task_finish completed", async () => {
    // Scripted replies depend on the actual tool_call_id emitted by the previous tool result.
    let lastBashCallId = "";
    let evidenceId = "";
    const replies: ScriptedReply[] = [];
    const serverRef: { reqs: RecordedChatRequest[] } = { reqs: [] };
    const script = async (req: RecordedChatRequest, index: number): Promise<ScriptedReply> => {
      serverRef.reqs.push(req);
      if (index === 0) {
        return toolReply("arona_bash", { command: "cat artifacts/flag.txt" }, "call_bash_1");
      }
      if (index === 1) {
        // Find the last tool message and extract tool_call_id.
        const msgs = (req.body as { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> }).messages;
        const toolMsg = [...msgs].reverse().find((m) => m.role === "tool");
        const parsed = parseToolJson(String(typeof toolMsg?.content === "string" ? toolMsg.content : "{}"));
        lastBashCallId = String((parsed["data"] as Record<string, unknown> | undefined)?.["tool_call_id"] ?? toolMsg?.tool_call_id ?? "");
        // Configurable state: bash result is the fake's default; evidence id is derived after recording.
        return toolReply("arona_record_evidence", { kind: "command_output", tool_call_id: lastBashCallId, note: "cat artifacts/flag.txt output contains candidate flag" }, "call_ev_1");
      }
      if (index === 2) {
        const msgs = (req.body as { messages: Array<{ role: string; content?: unknown }> }).messages;
        const toolMsg = [...msgs].reverse().find((m) => m.role === "tool");
        const parsed = parseToolJson(String(typeof toolMsg?.content === "string" ? toolMsg.content : "{}"));
        const evList = parsed["evidence_ids"];
        evidenceId = Array.isArray(evList) ? String(evList[0] ?? "") : "";
        return toolReply("arona_submit_flag", { candidate: "FLAG{fake_selfhosted_demo}", evidence_ids: [evidenceId], rationale: "observed in artifact output", confirmed_by_verifier: false }, "call_sub_1");
      }
      if (index === 3) {
        return toolReply("arona_task_finish", { status: "completed", summary: "Flag confirmed and accepted." }, "call_fin_1");
      }
      return { kind: "text", text: "Done." };
    };
    const server = await createMockOpenAIServer(script);
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.bashScript = [{ ok: true, summary: "FLAG{fake_selfhosted_demo}\n", exit_code: 0, data: { stdout: "FLAG{fake_selfhosted_demo}\n" } }];
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env);
    const ac = new AbortController();
    const outcome = await runner.runChallenge(ctx, ac.signal);

    expect(outcome.status).toBe("completed");
    expect(outcome.flagsAccepted).toBe(1);
    expect(outcome.flagsSubmitted).toBe(1);
    expect(outcome.summary).toContain("Flag confirmed");
    expect(outcome.evidenceIds.length).toBe(1);
    // Tool calls actually executed through Pi.
    expect(state.bashCalls.length).toBe(1);
    expect(state.bashCalls[0]!.command).toBe("cat artifacts/flag.txt");
    expect(state.evidenceCalls.length).toBe(1);
    expect(state.evidenceCalls[0]!.kind).toBe("command_output");
    expect(state.submitCalls.length).toBe(1);
    expect(state.submitCalls[0]!.candidate).toBe("FLAG{fake_selfhosted_demo}");
    expect(state.submitCalls[0]!.evidenceIds[0]).toBe(evidenceId);
    expect(state.finishCalls).toEqual([{ status: "completed", summary: "Flag confirmed and accepted." }]);
    expect(lastBashCallId).toBe("call_bash_1");
    // Upstream requests: system prompt first, tool schemas = commander allowlist, reasoning max.
    expect(server.requests.length).toBeGreaterThanOrEqual(4);
    expect(server.requests[0]!.reasoningEffort).toBe("max");
    expect(server.requests[0]!.model).toBe("test-model");
    // DB state: sessions (commander) + submissions + evidence.
    const sessions = env.db.prepare("SELECT * FROM sessions WHERE challenge_id = ?").all(ctx.challengeId) as Array<{ role: string; status: string; turns: number; tokens_in: number; tokens_out: number; pi_session_path: string | null }>;
    expect(sessions.some((s) => s.role === "commander" && s.status === "completed" && s.turns >= 1 && s.tokens_in > 0 && s.tokens_out > 0)).toBe(true);
    expect(env.db.listSubmissions(ctx.challengeId).length).toBe(1);
    expect(env.db.listEvidence(ctx.challengeId).length).toBe(1);
    expect(env.db.getChallenge(env.services.runId, ctx.challenge.uniqueCode)?.flags_correct).toBe(1);
    // Session file persisted under sessionDir with 0600 and no secrets.
    const cmdSess = sessions.find((s) => s.role === "commander")!;
    expect(cmdSess.pi_session_path).toBeTruthy();
    expect(cmdSess.pi_session_path!.startsWith(ctx.sessionDir)).toBe(true);
    expect(existsSync(cmdSess.pi_session_path!)).toBe(true);
    expect(statSync(cmdSess.pi_session_path!).mode & 0o777).toBe(0o600);
    const content = readFileSync(cmdSess.pi_session_path!, "utf8");
    expect(content).not.toContain(env.config.model.apiKey.revealForTrustedUse());
    expect(content).not.toContain(env.config.benchmark.token.revealForTrustedUse());
    // Server never logged the authorization value.
    expect(server.requests.every((r) => r.headers["authorization"] === "[REDACTED]")).toBe(true);
  });

  it("budget abort: short deadline stops a running session and reports budget_exhausted", async () => {
    let calls = 0;
    const server = await createMockOpenAIServer(async (req, index) => {
      calls += 1;
      if (index === 0) return toolReply("arona_bash", { command: "sleep 5" }, "call_slow_1");
      // Second request should never arrive if abort happens in tool time; if it does, slow down.
      return { kind: "text", text: "should not happen", delayMs: 3000 };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.bashDelayMs = 2500; // simulate long-running tool
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { deadlineMs: Date.now() + 300 });
    const started = Date.now();
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);
    const elapsed = Date.now() - started;
    expect(outcome.status).toBe("budget_exhausted");
    expect(elapsed).toBeLessThan(5000);
    expect(state.submitCalls.length).toBe(0);
    // Session row updated to budget_exhausted (or aborted) and cleanup ran.
    const sessions = env.db.prepare("SELECT * FROM sessions WHERE challenge_id = ?").all(ctx.challengeId) as Array<{ role: string; status: string }>;
    const cmd = sessions.find((s) => s.role === "commander");
    expect(cmd).toBeTruthy();
    expect(["budget_exhausted", "aborted"]).toContain(cmd!.status);
    // cleanup() is idempotent after finish.
    await runner.cleanup(ctx.challengeId);
    await runner.cleanup(ctx.challengeId);
  });

  it("external signal abort reports aborted and disposes session", async () => {
    const server = await createMockOpenAIServer(async (req, index) => {
      if (index === 0) return toolReply("arona_bash", { command: "sleep 10" }, "call_slow_2");
      return { kind: "text", text: "unexpected" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.bashDelayMs = 3000;
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { deadlineMs: Date.now() + 60_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const outcome = await runner.runChallenge(ctx, ac.signal);
    expect(["aborted", "budget_exhausted"]).toContain(outcome.status);
    expect(outcome.error).toBe("aborted");
    expect(outcome.flagsAccepted).toBe(0);
  });

  it("delegation: two specialists run, wait returns summary + evidence ids, and specialist sessions lack submit/delegate", async () => {
    const specialistBodies: Array<{ tools: string[] }> = [];
    let commanderTurn = 0;
    const server = await createMockOpenAIServer(async (req: RecordedChatRequest): Promise<ScriptedReply> => {
      const msgs = commanderMessages(req);
      const toolNames = (req.body as { tools?: Array<{ function?: { name?: string } }> }).tools?.map((t) => t.function?.name ?? "") ?? [];
      if (isSpecialistRequest(req)) {
        specialistBodies.push({ tools: toolNames });
        const last = msgs[msgs.length - 1]!;
        if (last.role === "user") {
          const text = messageText(last);
          const roleMatch = /\((\w+)\)/.exec(text);
          const role = roleMatch?.[1] ?? "unknown";
          return toolReply("arona_record_evidence", { kind: "observation", note: `${role} specialist observed reachable endpoint and crafted path` }, `call_spec_${role}_1`);
        }
        return { kind: "text", text: "Specialist summary: target reachable, evidence recorded." };
      }
      // Commander flow: keyed by count of commander requests so far.
      commanderTurn += 1;
      if (commanderTurn === 1) {
        return {
          kind: "toolCalls",
          toolCalls: [
            { id: "call_del_1", name: "arona_delegate", arguments: { role: "recon", task: "Enumerate the target endpoints", context_hint: "address http://127.0.0.1:8080" } },
            { id: "call_del_2", name: "arona_delegate", arguments: { role: "web", task: "Probe the login form for injection", context_hint: "address http://127.0.0.1:8080" } },
          ],
        };
      }
      if (commanderTurn === 2) {
        const jobIds: string[] = [];
        for (const m of msgs) {
          if (m.role === "tool" && typeof m.content === "string") {
            const parsed = parseToolJson(m.content);
            const data = parsed["data"] as Record<string, unknown> | undefined;
            if (typeof data?.["job_id"] === "string") jobIds.push(data["job_id"] as string);
          }
        }
        if (jobIds.length < 2) return { kind: "text", text: "no job ids found" };
        return {
          kind: "toolCalls",
          toolCalls: jobIds.slice(0, 2).map((id, i) => ({ id: `call_wait_${i}`, name: "arona_delegate_wait", arguments: { job_id: id, timeout_s: 5 } })),
        };
      }
      if (commanderTurn === 3) {
        const evIds: string[] = [];
        for (const m of msgs) {
          if (m.role === "tool" && typeof m.content === "string") {
            const parsed = parseToolJson(m.content);
            const ids = parsed["evidence_ids"];
            if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") evIds.push(id);
          }
        }
        return toolReply("arona_submit_flag", { candidate: "FLAG{delegated_demo}", evidence_ids: evIds.slice(0, 2), rationale: "specialist evidence", confirmed_by_verifier: false }, "call_sub_del");
      }
      if (commanderTurn === 4) {
        return toolReply("arona_task_finish", { status: "completed", summary: "Delegated specialists confirmed the path." }, "call_fin_del");
      }
      return { kind: "text", text: "done" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1 });
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.status).toBe("completed");
    expect(outcome.flagsAccepted).toBe(1);
    expect(state.delegateCalls.length).toBe(2);
    expect(state.delegateCalls.map((d) => d.role).sort()).toEqual(["recon", "web"]);
    expect(state.delegateWaitCalls.length).toBe(2);
    expect(state.submitCalls.length).toBe(1);
    // Specialist sessions got specialist-only tool allowlists (no submit/delegate/finish).
    expect(specialistBodies.length).toBeGreaterThanOrEqual(2);
    for (const sb of specialistBodies) {
      expect(sb.tools).not.toContain("arona_submit_flag");
      expect(sb.tools).not.toContain("arona_delegate");
      expect(sb.tools).not.toContain("arona_delegate_wait");
      expect(sb.tools).not.toContain("arona_task_finish");
      expect(sb.tools).toContain("arona_bash");
      expect(sb.tools).toContain("arona_record_evidence");
    }
    // DB: jobs done with summary + evidenceIds, specialist session rows created.
    const jobs = env.db.listJobs(ctx.challengeId);
    expect(jobs.length).toBe(2);
    for (const j of jobs) {
      expect(j.status).toBe("done");
      expect(j.depth).toBe(1);
      const rj = JSON.parse(j.result_json ?? "{}") as { summary?: string; evidenceIds?: string[] };
      expect(typeof rj.summary).toBe("string");
      expect(rj.summary).toContain("summary");
      expect(Array.isArray(rj.evidenceIds)).toBe(true);
      expect(rj.evidenceIds!.length).toBe(1);
    }
    const sessions = env.db.prepare("SELECT * FROM sessions WHERE challenge_id = ?").all(ctx.challengeId) as Array<{ role: string; status: string }>;
    expect(sessions.filter((s) => s.role === "specialist").length).toBe(2);
    expect(sessions.filter((s) => s.role === "specialist" && s.status === "completed").length).toBe(2);
    expect(sessions.find((s) => s.role === "commander")?.status).toBe("completed");
  });

  it("delegation concurrency: specialistConcurrency=1 allows 3 in flight (1 running + 2 queued) and rejects the 4th", async () => {
    const server = await createMockOpenAIServer(async (req) => {
      if (isSpecialistRequest(req)) return { kind: "text", text: "specialist done", delayMs: 50 };
      return { kind: "text", text: "commander done" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url, envOverrides: { ARONA_SPECIALIST_CONCURRENCY: "1" } });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const ctx = makeChallengeContext(env);
    const f = makeRunnerDeps(env, rt, state);
    // Use the delegate manager directly with the same wiring.
    const evidenceStub = await f.evidenceFactory!(subCtxFor(env, ctx));
    const submissionStub = await f.submissionFactory!(subCtxFor(env, ctx), evidenceStub);
    const storageStub = await f.storageFactory!(subCtxFor(env, ctx));
    const executorStub = await f.execRunnerFactory!(subCtxFor(env, ctx));
    const mgr = new DelegateManagerImpl({
      services: env.services,
      config: env.config,
      runtime: rt.runtime,
      model: rt.model,
      challenge: ctx,
      workspace: ctx.workspace,
      sessionDir: ctx.sessionDir,
      parentSessionId: "sess_cmd",
      specialistConcurrency: 1,
      budget: { deadlineMs: Date.now() + 60_000 },
      toolFactory: (deps) => buildFakeTools(deps, state),
      executor: executorStub,
      evidence: evidenceStub,
      submission: submissionStub,
      storage: storageStub,
      pollMs: 5,
    });
    toClean.push({ server, env, rt });
    const r1 = await mgr.enqueue({ role: "recon", task: "job 1" });
    const r2 = await mgr.enqueue({ role: "recon", task: "job 2" });
    const r3 = await mgr.enqueue({ role: "recon", task: "job 3" });
    expect(r1.status).toBe("queued");
    expect(r2.status).toBe("queued");
    expect(r3.status).toBe("queued");
    await expect(mgr.enqueue({ role: "recon", task: "job 4" })).rejects.toThrow(/delegate limit reached/);
    expect(mgr.concurrencyLimit).toBe(1);
    // Wait for all three to complete; only one should ever run at a time (max observed concurrency 1).
    let maxRunning = 0;
    const poll = setInterval(() => {
      if (mgr.activeCount > maxRunning) maxRunning = mgr.activeCount;
    }, 2);
    const done = await Promise.all([mgr.wait(r1.jobId, 10_000), mgr.wait(r2.jobId, 10_000), mgr.wait(r3.jobId, 10_000)]);
    clearInterval(poll);
    expect(maxRunning).toBe(1);
    for (const d of done) {
      expect(d.status).toBe("done");
      expect(d.summary).toContain("specialist done");
    }
    // Unknown job id.
    const unknown = await mgr.wait("job_nope", 100);
    expect(unknown.status).toBe("unknown");
    // Wait timeout for a not-yet-started queued job keeps status queued.
    // (covered implicitly)
    // Budget remaining zero / disabled concurrency cases:
    await mgr.abortAll();
    expect(mgr.isClosed()).toBe(true);
    await expect(mgr.enqueue({ role: "recon", task: "after close" })).rejects.toThrow(/closed|disabled/i);
  });

  it("abortAll cancels queued and running specialists and wait() returns cancelled", async () => {
    const server = await createMockOpenAIServer(async (req) => {
      if (isSpecialistRequest(req)) {
        // Slow specialist that stays active until aborted.
        const msgs = commanderMessages(req);
        const last = msgs[msgs.length - 1]!;
        if (last.role === "user") return toolReply("arona_bash", { command: "sleep 30" }, "call_slow_spec");
        return { kind: "text", text: "should not finish", delayMs: 20_000 };
      }
      return { kind: "text", text: "commander" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url, envOverrides: { ARONA_SPECIALIST_CONCURRENCY: "1" } });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.bashDelayMs = 5000;
    const ctx = makeChallengeContext(env);
    const f = makeRunnerDeps(env, rt, state);
    const evidenceStub = await f.evidenceFactory!(subCtxFor(env, ctx));
    const submissionStub = await f.submissionFactory!(subCtxFor(env, ctx), evidenceStub);
    const storageStub = await f.storageFactory!(subCtxFor(env, ctx));
    const executorStub = await f.execRunnerFactory!(subCtxFor(env, ctx));
    const mgr = new DelegateManagerImpl({
      services: env.services,
      config: env.config,
      runtime: rt.runtime,
      model: rt.model,
      challenge: ctx,
      workspace: ctx.workspace,
      sessionDir: ctx.sessionDir,
      parentSessionId: "sess_cmd",
      specialistConcurrency: 1,
      budget: { deadlineMs: Date.now() + 60_000 },
      toolFactory: (deps) => buildFakeTools(deps, state),
      executor: executorStub,
      evidence: evidenceStub,
      submission: submissionStub,
      storage: storageStub,
      pollMs: 5,
    });
    toClean.push({ server, env, rt });
    const r1 = await mgr.enqueue({ role: "recon", task: "long running job" });
    const r2 = await mgr.enqueue({ role: "web", task: "queued job" });
    // Wait until r1 is running.
    for (let i = 0; i < 100 && mgr.activeCount < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(mgr.activeCount).toBe(1);
    const started = Date.now();
    await mgr.abortAll();
    expect(Date.now() - started).toBeLessThan(4000);
    const d1 = await mgr.wait(r1.jobId, 500);
    const d2 = await mgr.wait(r2.jobId, 500);
    expect(d1.status).toBe("cancelled");
    expect(d2.status).toBe("cancelled");
    const jobs = env.db.listJobs(ctx.challengeId);
    expect(jobs.length).toBe(2);
    expect(jobs.every((j) => j.status === "cancelled")).toBe(true);
  });

  it("specialist timeout: per-job cap marks job failed and disposes session", async () => {
    const server = await createMockOpenAIServer(async (req) => {
      if (isSpecialistRequest(req)) {
        const msgs = commanderMessages(req);
        const last = msgs[msgs.length - 1]!;
        if (last.role === "user") return toolReply("arona_bash", { command: "sleep 20" }, "call_spec_timeout");
        return { kind: "text", text: "late" };
      }
      return { kind: "text", text: "cmd" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.bashDelayMs = 10_000;
    const ctx = makeChallengeContext(env);
    const f = makeRunnerDeps(env, rt, state);
    const evidenceStub = await f.evidenceFactory!(subCtxFor(env, ctx));
    const submissionStub = await f.submissionFactory!(subCtxFor(env, ctx), evidenceStub);
    const storageStub = await f.storageFactory!(subCtxFor(env, ctx));
    const executorStub = await f.execRunnerFactory!(subCtxFor(env, ctx));
    const mgr = new DelegateManagerImpl({
      services: env.services,
      config: env.config,
      runtime: rt.runtime,
      model: rt.model,
      challenge: ctx,
      workspace: ctx.workspace,
      sessionDir: ctx.sessionDir,
      parentSessionId: "sess_cmd",
      specialistConcurrency: 1,
      budget: { deadlineMs: Date.now() + 60_000 },
      perJobDeadlineCapMs: 400,
      toolFactory: (deps) => buildFakeTools(deps, state),
      executor: executorStub,
      evidence: evidenceStub,
      submission: submissionStub,
      storage: storageStub,
      pollMs: 5,
    });
    toClean.push({ server, env, rt });
    const r = await mgr.enqueue({ role: "recon", task: "timeout test" });
    const res = await mgr.wait(r.jobId, 5000);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("delegate_timeout");
    expect(mgr.activeCount).toBe(0);
    const jobs = env.db.listJobs(ctx.challengeId);
    expect(jobs[0]!.status).toBe("failed");
    const sess = env.db.prepare("SELECT status FROM sessions WHERE role = 'specialist'").all() as Array<{ status: string }>;
    expect(sess.length).toBe(1);
    expect(["aborted", "failed"]).toContain(sess[0]!.status);
  });

  it("rejects invalid roles, empty tasks, and depth>0 managers (specialists cannot delegate)", async () => {
    const server = await createMockOpenAIServer([{ kind: "text", text: "x" }]);
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const ctx = makeChallengeContext(env);
    const state = makeFakeToolState();
    const f = makeRunnerDeps(env, rt, state);
    const evidenceStub = await f.evidenceFactory!(subCtxFor(env, ctx));
    const submissionStub = await f.submissionFactory!(subCtxFor(env, ctx), evidenceStub);
    const storageStub = await f.storageFactory!(subCtxFor(env, ctx));
    const executorStub = await f.execRunnerFactory!(subCtxFor(env, ctx));
    toClean.push({ server, env, rt });
    const base = {
      services: env.services,
      config: env.config,
      runtime: rt.runtime,
      model: rt.model,
      challenge: ctx,
      workspace: ctx.workspace,
      sessionDir: ctx.sessionDir,
      parentSessionId: "sess_cmd",
      specialistConcurrency: 2,
      budget: { deadlineMs: Date.now() + 60_000 },
      toolFactory: (deps: ToolBuildDeps) => buildFakeTools(deps, state),
      executor: executorStub,
      evidence: evidenceStub,
      submission: submissionStub,
      storage: storageStub,
    };
    const nested = new DelegateManagerImpl({ ...base, depth: 1 });
    await expect(nested.enqueue({ role: "recon", task: "nested" })).rejects.toThrow(/depth/i);

    const zero = new DelegateManagerImpl({ ...base, specialistConcurrency: 0 });
    await expect(zero.enqueue({ role: "recon", task: "disabled" })).rejects.toThrow(/disabled/i);

    const mgr = new DelegateManagerImpl({ ...base, pollMs: 5 });
    await expect(mgr.enqueue({ role: "commander" as never, task: "bad role" })).rejects.toThrow(/unknown specialist role/i);
    await expect(mgr.enqueue({ role: "recon", task: "   " })).rejects.toThrow(/non-empty/i);
    // The real specialist tool factory cannot expose submit: buildFakeTools with role specialist lacks it.
    const specTools = buildFakeTools({ services: env.services, challenge: ctx, executor: executorStub, evidence: evidenceStub, submission: submissionStub, storage: storageStub, role: "specialist", sessionId: "s1" }, state).map((t) => t.name);
    expect(specTools).not.toContain("arona_submit_flag");
    expect(specTools).not.toContain("arona_delegate");
    await mgr.abortAll();
  });

  it("finish without submit derives failed (no_finish_signal) when prompt ends silently", async () => {
    const server = await createMockOpenAIServer([{ kind: "text", text: "I could not find anything." }]);
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env);
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("no_finish_signal");
    expect(outcome.summary).toContain("ended without calling arona_task_finish");
  });

  it("submission AuthError during run maps outcome to failed with error AuthError", async () => {
    const server = await createMockOpenAIServer(async (req, index) => {
      if (index === 0) return toolReply("arona_submit_flag", { candidate: "FLAG{fake}", evidence_ids: ["ev_x"], rationale: "auth test" }, "call_sub_auth");
      if (index === 1) return toolReply("arona_task_finish", { status: "failed", summary: "auth rejected" }, "call_fin_auth");
      return { kind: "text", text: "end" };
    });
    const env = makeTestEnv({ modelBaseUrl: server.url });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    state.submitOutcome = "auth_error";
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env);
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("AuthError");
  });
});
