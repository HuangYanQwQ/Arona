/**
 * P0-1: model-layer transient error recovery in the commander.
 *
 * Real Pi AgentSession + deterministic mock OpenAI SSE server that injects gateway errors
 * (403 Cloudflare HTML, 5xx HTML, 401/400 permanent). Asserts:
 *  - a transient gateway error does not end the task while deadline remains;
 *  - accepted flags and evidence survive recovery;
 *  - bounded recovery attempts, then MODEL_ERROR_UNRECOVERED (partial when flags exist);
 *  - permanent auth/request errors fail fast without a recovery loop;
 *  - backoff respects the deadline.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createCommanderRunner, type CommanderRunnerDeps } from "../../src/agent/commander.js";
import { createAronaModelRuntime, type AronaModelRuntime } from "../../src/agent/provider.js";
import { createMockOpenAIServer, type MockOpenAIServer, type ScriptedReply, type RecordedChatRequest } from "../../src/mock/openai-server.js";
import { makeTestEnv, makeChallengeContext, type TestEnv } from "../helpers/test-env.js";
import { buildFakeTools, makeFakeToolState, type FakeToolState } from "../helpers/fake-tools.js";
import type { CommanderRunner, ToolBuildDeps, SubmissionGate, EvidenceService } from "../../src/contracts.js";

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

const CLOUDFLARE_403_HTML =
  "<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1><p>cloudflare</p></body></html>";

function gatewayError(httpStatus: number, httpBody = CLOUDFLARE_403_HTML): ScriptedReply {
  return { kind: "text", text: "", httpStatus, httpBody };
}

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

type ApiMsg = { role: string; content?: unknown; tool_call_id?: string };

function findLastToolMessage(msgs: ApiMsg[]): ApiMsg | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "tool") return m;
  }
  return undefined;
}

function messagesOf(req: RecordedChatRequest): ApiMsg[] {
  return ((req.body as { messages?: ApiMsg[] }).messages ?? []);
}

function messageText(m: ApiMsg): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p && typeof p === "object" ? String((p as { text?: unknown }).text ?? "") : "")).join("\n");
  }
  return "";
}

function makeRunnerDeps(env: TestEnv, rt: AronaModelRuntime, state: FakeToolState): CommanderRunnerDeps {
  const submissionBase: SubmissionGate = {
    async submit(challengeId, _uniqueCode, input) {
      const db = env.db;
      const hash = `hash_${input.candidate}`;
      if (db.getSubmissionByHash(challengeId, hash)) {
        return {
          receipt: {
            id: "dup",
            challengeId,
            candidateHash: hash,
            evidenceIds: input.evidenceIds,
            requestId: "req_dup",
            responseJson: {} as Record<string, never>,
            inferredResult: "duplicate" as const,
            createdAt: new Date().toISOString(),
          },
          message: "duplicate",
        };
      }
      db.claimSubmission({
        id: `sub_${Math.random().toString(16).slice(2)}`,
        challenge_id: challengeId,
        candidate_hash: hash,
        evidence_ids_json: JSON.stringify(input.evidenceIds),
        request_id: "req_1",
        response_json: JSON.stringify({ status: "accepted" }),
        inferred_result: "accepted",
        rationale: input.rationale,
        created_at: new Date().toISOString(),
      });
      const ch = db.listChallenges(env.services.runId).find((c) => c.status === "ACTIVE" || c.status === "COMPLETED");
      if (ch) db.updateChallengeStatus(env.services.runId, ch.unique_code, ch.status, { flagsCorrect: (ch.flags_correct ?? 0) + 1 });
      return {
        receipt: {
          id: "sub",
          challengeId,
          candidateHash: hash,
          evidenceIds: input.evidenceIds,
          requestId: "req_1",
          responseJson: { status: "accepted" },
          inferredResult: "accepted",
          createdAt: new Date().toISOString(),
        },
        message: "submission accepted",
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
  };
}

/** Fast recovery backoff so tests stay deterministic and quick. */
const FAST_RECOVERY_ENV = {
  ARONA_MODEL_RECOVERY_BASE_MS: "1",
  ARONA_MODEL_RECOVERY_MAX_DELAY_MS: "5",
};

async function setup(
  script: ScriptedReply[] | ((req: RecordedChatRequest, index: number) => ScriptedReply | Promise<ScriptedReply>),
  opts: { state?: FakeToolState; envOverrides?: Record<string, string> } = {},
) {
  const server = await createMockOpenAIServer(script);
  const env = makeTestEnv({ modelBaseUrl: server.url, envOverrides: { ...FAST_RECOVERY_ENV, ...(opts.envOverrides ?? {}) } });
  const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
  const state = opts.state ?? makeFakeToolState();
  toClean.push({ server, env, rt });
  return { server, env, rt, state };
}

describe("commander model-layer recovery (P0-1)", () => {
  it("recovers from a 403 HTML gateway error and completes the task (ARONA_PI_RETRY_ENABLED=1)", async () => {
    const script = async (req: RecordedChatRequest, index: number): Promise<ScriptedReply> => {
      if (index === 0) return gatewayError(403);
      if (index === 1) return toolReply("arona_bash", { command: "cat artifacts/flag.txt" }, "call_bash_1");
      if (index === 2) {
        const toolMsg = findLastToolMessage(messagesOf(req));
        const parsed = parseToolJson(typeof toolMsg?.content === "string" ? toolMsg.content : "{}");
        const tcId = String((parsed["data"] as Record<string, unknown> | undefined)?.["tool_call_id"] ?? "call_bash_1");
        return toolReply("arona_record_evidence", { kind: "command_output", tool_call_id: tcId }, "call_ev_1");
      }
      if (index === 3) {
        const toolMsg = findLastToolMessage(messagesOf(req));
        const parsed = parseToolJson(typeof toolMsg?.content === "string" ? toolMsg.content : "{}");
        const evIds = parsed["evidence_ids"];
        const evId = Array.isArray(evIds) ? String(evIds[0] ?? "") : "";
        return toolReply("arona_submit_flag", { candidate: "FLAG{recover_after_403}", evidence_ids: [evId], rationale: "flag from artifacts/flag.txt output" }, "call_sub_1");
      }
      if (index === 4) return toolReply("arona_task_finish", { status: "completed", summary: "Recovered from gateway error and submitted." }, "call_fin_1");
      return { kind: "text", text: "done" };
    };
    const { server, env, rt, state } = await setup(script, { envOverrides: { ARONA_PI_RETRY_ENABLED: "1" } });
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1 });
    state.bashScript = [{ ok: true, summary: "FLAG{recover_after_403}\n", exit_code: 0, data: { stdout: "FLAG{recover_after_403}\n" } }];

    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.status).toBe("completed");
    expect(outcome.flagsAccepted).toBe(1);
    expect(outcome.flagsSubmitted).toBe(1);
    expect(outcome.evidenceIds.length).toBe(1);
    expect(state.submitCalls.length).toBe(1);
    expect(state.submitCalls[0]!.candidate).toBe("FLAG{recover_after_403}");
    // 1 failed request + 4 scripted steps; Pi's built-in retry does not match 403 HTML, so recovery drove it.
    expect(server.requests.length).toBeGreaterThanOrEqual(5);
    // The recovery request is a new user continuation message while the initial task prompt is still present.
    const secondMsgs = messagesOf(server.requests[1]!);
    const userTexts = secondMsgs.filter((m) => m.role === "user").map(messageText);
    expect(userTexts.some((t) => t.includes("Task code:"))).toBe(true);
    expect(userTexts.some((t) => /continue|recovery|resume/i.test(t))).toBe(true);
    // The errored assistant turn is not replayed to the model.
    const assistantMsgs = secondMsgs.filter((m) => m.role === "assistant");
    expect(assistantMsgs.length).toBe(0);
    // Recovery is logged (redacted) without leaking the key or candidate.
    const logText = JSON.stringify(env.logs);
    expect(logText).toContain("model_error_recovery");
    expect(logText).not.toContain("FLAG{recover_after_403}");
    expect(logText).not.toContain(env.config.model.apiKey.revealForTrustedUse());
    // Session handoff records recovery attempts.
    const sess = env.db.prepare("SELECT handoff_json FROM sessions WHERE role = 'commander'").get() as { handoff_json: string | null };
    expect(sess.handoff_json ?? "").toContain("recoveryAttempts");
  });

  it("preserves an accepted flag + evidence across a transient error and continues to the second flag", async () => {
    const script = async (req: RecordedChatRequest, index: number): Promise<ScriptedReply> => {
      if (index === 0) return toolReply("arona_bash", { command: "step1" }, "call_bash_1");
      if (index === 1) {
        return toolReply("arona_record_evidence", { kind: "command_output", tool_call_id: "call_bash_1" }, "call_ev_1");
      }
      if (index === 2) {
        const toolMsg = findLastToolMessage(messagesOf(req));
        const parsed = parseToolJson(typeof toolMsg?.content === "string" ? toolMsg.content : "{}");
        const evId = Array.isArray(parsed["evidence_ids"]) ? String(parsed["evidence_ids"][0] ?? "") : "";
        return toolReply("arona_submit_flag", { candidate: "FLAG{first_flag_ok}", evidence_ids: [evId], rationale: "first flag" }, "call_sub_1");
      }
      if (index === 3) return gatewayError(403);
      if (index === 4) return toolReply("arona_bash", { command: "step2" }, "call_bash_2");
      if (index === 5) {
        return toolReply("arona_record_evidence", { kind: "command_output", tool_call_id: "call_bash_2" }, "call_ev_2");
      }
      if (index === 6) {
        const toolMsg = findLastToolMessage(messagesOf(req));
        const parsed = parseToolJson(typeof toolMsg?.content === "string" ? toolMsg.content : "{}");
        const evId = Array.isArray(parsed["evidence_ids"]) ? String(parsed["evidence_ids"][0] ?? "") : "";
        return toolReply("arona_submit_flag", { candidate: "FLAG{second_flag_ok}", evidence_ids: [evId], rationale: "second flag" }, "call_sub_2");
      }
      if (index === 7) return toolReply("arona_task_finish", { status: "completed", summary: "Both flags accepted." }, "call_fin_2");
      return { kind: "text", text: "done" };
    };
    const { env, rt, state } = await setup(script);
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 2 });
    state.bashScript = [
      { ok: true, summary: "FLAG{first_flag_ok}\n", exit_code: 0, data: { stdout: "FLAG{first_flag_ok}\n" } },
      { ok: true, summary: "FLAG{second_flag_ok}\n", exit_code: 0, data: { stdout: "FLAG{second_flag_ok}\n" } },
    ];

    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.status).toBe("completed");
    expect(outcome.flagsAccepted).toBe(2);
    expect(outcome.flagsSubmitted).toBe(2);
    expect(outcome.evidenceIds.length).toBe(2);
    expect(state.submitCalls.map((s) => s.candidate)).toEqual(["FLAG{first_flag_ok}", "FLAG{second_flag_ok}"]);
    expect(env.db.listSubmissions(ctx.challengeId).filter((r) => r.inferred_result === "accepted").length).toBe(2);
  });

  it("gives up after bounded recovery attempts with MODEL_ERROR_UNRECOVERED (no flags)", async () => {
    const server = await createMockOpenAIServer(() => gatewayError(403));
    const env = makeTestEnv({ modelBaseUrl: server.url, envOverrides: { ...FAST_RECOVERY_ENV, ARONA_MODEL_RECOVERY_MAX_ATTEMPTS: "2" } });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1 });
    const started = Date.now();
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);
    const elapsed = Date.now() - started;

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("MODEL_ERROR_UNRECOVERED");
    expect(outcome.flagsAccepted).toBe(0);
    // 1 initial request + 2 recovery attempts.
    expect(server.requests.length).toBe(3);
    expect(elapsed).toBeLessThan(10_000);
    expect(state.submitCalls.length).toBe(0);
  });

  it("unrecovered persistent error after one accepted flag yields partial and keeps the flag", async () => {
    const script = async (req: RecordedChatRequest, index: number): Promise<ScriptedReply> => {
      if (index === 0) return toolReply("arona_bash", { command: "get flag" }, "call_bash_1");
      if (index === 1) return toolReply("arona_record_evidence", { kind: "command_output", tool_call_id: "call_bash_1" }, "call_ev_1");
      if (index === 2) {
        const toolMsg = findLastToolMessage(messagesOf(req));
        const parsed = parseToolJson(typeof toolMsg?.content === "string" ? toolMsg.content : "{}");
        const evId = Array.isArray(parsed["evidence_ids"]) ? String(parsed["evidence_ids"][0] ?? "") : "";
        return toolReply("arona_submit_flag", { candidate: "FLAG{kept_after_error}", evidence_ids: [evId], rationale: "first flag" }, "call_sub_1");
      }
      return gatewayError(403);
    };
    const { env, rt, state } = await setup(script, { envOverrides: { ARONA_MODEL_RECOVERY_MAX_ATTEMPTS: "2" } });
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 2 });
    state.bashScript = [{ ok: true, summary: "FLAG{kept_after_error}\n", exit_code: 0, data: { stdout: "FLAG{kept_after_error}\n" } }];

    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.flagsAccepted).toBe(1);
    expect(outcome.flagsSubmitted).toBe(1);
    expect(outcome.error).toBe("MODEL_ERROR_UNRECOVERED");
    expect(["partial", "budget_exhausted"]).toContain(outcome.status);
    expect(outcome.status).toBe("partial");
    expect(state.submitCalls.length).toBe(1);
    expect(env.db.listSubmissions(ctx.challengeId)[0]!.inferred_result).toBe("accepted");
  });

  it("does not retry permanent auth errors (401 invalid api key): fails fast with MODEL_ERROR_UNRECOVERABLE", async () => {
    const script: ScriptedReply[] = [
      { kind: "text", text: "", httpStatus: 401, httpBody: JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error", code: "invalid_api_key" } }), httpContentType: "application/json" },
    ];
    const { server, env, rt, state } = await setup(script);
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1 });

    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("MODEL_ERROR_UNRECOVERABLE");
    expect(server.requests.length).toBe(1);
    expect(env.logs.some((l) => l.msg === "model_error_unrecoverable")).toBe(true);
  });

  it("does not retry permanent 400 request errors (invalid request / model not found)", async () => {
    const script: ScriptedReply[] = [
      { kind: "text", text: "", httpStatus: 400, httpBody: JSON.stringify({ error: { message: "invalid model id", type: "invalid_request_error", code: "model_not_found" } }), httpContentType: "application/json" },
    ];
    const { server, env, rt, state } = await setup(script);
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1 });

    const outcome = await runner.runChallenge(ctx, new AbortController().signal);

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("MODEL_ERROR_UNRECOVERABLE");
    expect(server.requests.length).toBe(1);
  });

  it("long recovery backoff stops at the deadline (reports budget_exhausted quickly)", async () => {
    const server = await createMockOpenAIServer(() => gatewayError(503));
    const env = makeTestEnv({
      modelBaseUrl: server.url,
      envOverrides: { ARONA_MODEL_RECOVERY_BASE_MS: "5000", ARONA_MODEL_RECOVERY_MAX_DELAY_MS: "60000", ARONA_PI_RETRY_ENABLED: "0" },
    });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1, deadlineMs: Date.now() + 150 });
    const started = Date.now();
    const outcome = await runner.runChallenge(ctx, new AbortController().signal);
    const elapsed = Date.now() - started;

    expect(["budget_exhausted", "failed"]).toContain(outcome.status);
    expect(outcome.status).toBe("budget_exhausted");
    expect(elapsed).toBeLessThan(2500);
    // No hanging backoff sleeps beyond the deadline; at most the initial request was sent.
    expect(server.requests.length).toBeLessThanOrEqual(2);
  });
});

describe("model error classification and interruptible backoff (adversarial review)", () => {
  it("classifies bodyless/plain-text 403 gateway errors as recoverable, JSON 403 auth as permanent", async () => {
    const { classifyModelError } = await import("../../src/agent/model-errors.js");
    expect(classifyModelError("403 status code (no body)")).toBe("recoverable");
    expect(classifyModelError("403 Forbidden")).toBe("recoverable");
    expect(classifyModelError("403 <!DOCTYPE html><html><head><title>403</title></head><body>cloudflare</body></html>")).toBe("recoverable");
    expect(classifyModelError('403: {"message":"invalid api key","code":"invalid_api_key"}')).toBe("permanent");
    expect(classifyModelError('403: {"message":"forbidden_api_key (api key revoked)","code":"forbidden_api_key"}')).toBe("permanent");
    expect(classifyModelError("403 Forbidden")).toBe("recoverable");
    // Unchanged common cases.
    expect(classifyModelError("503: service unavailable")).toBe("recoverable");
    expect(classifyModelError("401: invalid api key")).toBe("permanent");
    expect(classifyModelError("fetch failed: connect ECONNRESET")).toBe("recoverable");
    expect(classifyModelError("400: invalid model id model_not_found")).toBe("permanent");
  });

  it("wakes from a long recovery backoff promptly when the external signal aborts", async () => {
    const server = await createMockOpenAIServer(() => gatewayError(503));
    const env = makeTestEnv({
      modelBaseUrl: server.url,
      envOverrides: { ARONA_MODEL_RECOVERY_BASE_MS: "60000", ARONA_MODEL_RECOVERY_MAX_DELAY_MS: "600000", ARONA_PI_RETRY_ENABLED: "0" },
    });
    const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
    const state = makeFakeToolState();
    const runner = createCommanderRunner(makeRunnerDeps(env, rt, state));
    toClean.push({ server, env, rt, runner });
    const ctx = makeChallengeContext(env, { flagsTotal: 1, deadlineMs: Date.now() + 120_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const started = Date.now();
    const outcome = await runner.runChallenge(ctx, ac.signal);
    const elapsed = Date.now() - started;
    expect(outcome.status).toBe("aborted");
    expect(elapsed).toBeLessThan(3000); // far below the 60s backoff
    expect(server.requests.length).toBe(1);
  });
});
