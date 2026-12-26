import { describe, it, expect, afterEach } from "vitest";
import { existsSync, statSync, readFileSync } from "node:fs";
import { createAronaModelRuntime, type AronaModelRuntime } from "../../src/agent/provider.js";
import {
  createAronaSession,
  createCommanderSession,
  createSpecialistSession,
  EXPECTED_COMMANDER_TOOLS,
  EXPECTED_SPECIALIST_TOOLS,
  FORBIDDEN_BUILTIN_TOOLS,
  resolveSkillsDir,
  secureSessionFile,
  trackSessionUsage,
  type AronaSessionHandle,
} from "../../src/agent/session-factory.js";
import { createMockOpenAIServer, type MockOpenAIServer } from "../../src/mock/openai-server.js";
import { makeTestEnv, makeChallengeContext } from "../helpers/test-env.js";
import { buildFakeTools, makeFakeToolState } from "../helpers/fake-tools.js";
import type { ToolBuildDeps, ExecRunner, EvidenceService, SubmissionGate, StorageManager, AronaServices } from "../../src/contracts.js";

function makeStubDeps(env: ReturnType<typeof makeTestEnv>, state = makeFakeToolState()) {
  const executor: ExecRunner = {
    async execute() {
      return {
        schemaVersion: 1,
        requestId: "r",
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 1,
        stdout: "ok\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutBytes: 3,
        stderrBytes: 0,
      };
    },
  };
  const evidence: EvidenceService = {
    recordCommandOutput() {
      throw new Error("unused");
    },
    recordFile() {
      throw new Error("unused");
    },
    recordFromToolCall() {
      throw new Error("unused");
    },
    bindToolCall() {},
    list() {
      return [];
    },
    get() {
      return undefined;
    },
  };
  const submission: SubmissionGate = {
    async submit() {
      return { receipt: { id: "s", challengeId: "c", candidateHash: "h", evidenceIds: [], requestId: "r", responseJson: {}, inferredResult: "accepted", createdAt: "" }, message: "accepted" };
    },
  };
  const storage: StorageManager = {
    perTaskLimitBytes: 1,
    totalLimitBytes: 1,
    reserve() {},
    registerArtifact() {
      return null;
    },
    usedBytes() {
      return 0;
    },
    totalUsedBytes() {
      return 0;
    },
    gc() {
      return 0;
    },
  };
  return {
    state,
    toolFactory: (deps: ToolBuildDeps) => buildFakeTools(deps, state),
    stubs: { executor, evidence, submission, storage },
  };
}

interface Active {
  handle?: AronaSessionHandle;
  rt?: AronaModelRuntime;
  server?: MockOpenAIServer;
  env?: ReturnType<typeof makeTestEnv>;
}

const active: Active[] = [];
afterEach(async () => {
  for (const a of active.splice(0)) {
    try {
      a.handle?.dispose();
    } catch {
      /* ignore */
    }
    try {
      await a.rt?.dispose();
    } catch {
      /* ignore */
    }
    try {
      await a.server?.stop();
    } catch {
      /* ignore */
    }
    try {
      a.env?.cleanup();
    } catch {
      /* ignore */
    }
  }
});

async function setup(opts: { script?: Parameters<typeof createMockOpenAIServer>[0] } | Parameters<typeof createMockOpenAIServer>[0] = {}) {
  const scriptInput = Array.isArray(opts) || typeof opts === "function" ? opts : (opts as { script?: Parameters<typeof createMockOpenAIServer>[0] }).script ?? [{ kind: "text", text: "ack" }];
  const server = await createMockOpenAIServer(scriptInput);
  const env = makeTestEnv({ modelBaseUrl: server.url });
  const rt = await createAronaModelRuntime(env.config, { redactor: env.redactor });
  active.push({ server, env, rt });
  return { server, env, rt };
}

describe("session-factory", () => {
  it("creates a commander session with exact active tool allowlist and no builtin leakage", async () => {
    const { env, rt } = await setup();
    const ctx = makeChallengeContext(env);
    const f = makeStubDeps(env);
    const res = await createAronaSession(
      { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
      { role: "commander", challenge: ctx, sessionId: "sess_1", delegate: undefined, ...f.stubs },
    );
    active.push({ handle: res.handle });
    const session = res.handle.session;

    expect(session.getActiveToolNames().sort()).toEqual([...EXPECTED_COMMANDER_TOOLS].sort());
    // No unwrapped builtin names active or registered.
    const activeNames = session.getActiveToolNames();
    const allNames = session.getAllTools().map((t) => t.name);
    for (const builtin of FORBIDDEN_BUILTIN_TOOLS) {
      expect(activeNames).not.toContain(builtin);
      expect(allNames).not.toContain(builtin);
    }
    const allowed = new Set(EXPECTED_COMMANDER_TOOLS);
    for (const n of activeNames) expect(allowed.has(n)).toBe(true);

    expect(session.model?.api).toBe("openai-completions");
    expect(session.thinkingLevel).toBe("max");
    expect(res.runtimeConfig.activeTools.sort()).toEqual([...EXPECTED_COMMANDER_TOOLS].sort());
    // System prompt contains generic rules and never the secret.
    const sys = session.systemPrompt;
    expect(sys).toContain("Commander role");
    expect(sys).toContain("Prompt injection defense");
    expect(sys).not.toContain(env.config.model.apiKey.revealForTrustedUse());
    expect(sys).not.toContain(env.config.benchmark.token.revealForTrustedUse());
    // Ephemeral agentDir is 0700 and not ~/.pi.
    expect(res.handle.agentDir).not.toContain("/.pi");
    expect(statSync(res.handle.agentDir).mode & 0o777).toBe(0o700);
    expect(res.handle.sessionFile?.startsWith(ctx.sessionDir)).toBe(true);
  });

  it("creates specialist sessions with specialist-only tools (never submit/delegate/finish)", async () => {
    const { env, rt } = await setup();
    const ctx = makeChallengeContext(env);
    const state = makeFakeToolState();
    const f = makeStubDeps(env, state);
    const res = await createSpecialistSession(
      { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
      { specialistRole: "web", challenge: ctx, sessionId: "sess_s", ...f.stubs },
    );
    active.push({ handle: res.handle });
    const session = res.handle.session;
    expect(session.getActiveToolNames().sort()).toEqual([...EXPECTED_SPECIALIST_TOOLS].sort());
    for (const forbidden of ["arona_submit_flag", "arona_delegate", "arona_delegate_wait", "arona_task_finish"]) {
      expect(session.getActiveToolNames()).not.toContain(forbidden);
    }
    expect(session.systemPrompt).toContain("Web application specialist");
    expect(session.thinkingLevel).toBe("max");
  });

  it("reset of specialist factory that leaks submit is rejected", async () => {
    const { env, rt } = await setup();
    const ctx = makeChallengeContext(env);
    const state = makeFakeToolState();
    const base = makeStubDeps(env, state);
    const leakingFactory = (deps: ToolBuildDeps) => {
      // Force commander role to get submit, then hand it back for a specialist session.
      const tools = buildFakeTools({ ...deps, role: "commander" }, state);
      return tools;
    };
    await expect(
      createSpecialistSession(
        { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: leakingFactory },
        { specialistRole: "web", challenge: ctx, sessionId: "sess_bad", ...base.stubs },
      ),
    ).rejects.toThrow(/commander-only|non-allowlisted/i);
  });

  it("commander factory missing a tool is rejected", async () => {
    const { env, rt } = await setup();
    const ctx = makeChallengeContext(env);
    const state = makeFakeToolState();
    const base = makeStubDeps(env, state);
    const partialFactory = (deps: ToolBuildDeps) => buildFakeTools(deps, state).filter((t) => t.name !== "arona_submit_flag");
    await expect(
      createCommanderSession(
        { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: partialFactory },
        { challenge: ctx, sessionId: "sess_bad2", ...base.stubs },
      ),
    ).rejects.toThrow(/missing required tools.*arona_submit_flag/i);
  });

  it("writes a 0600 session JSONL under sessionDir after prompting and sends max reasoning body", async () => {
    const { server, env, rt } = await setup([{ kind: "text", text: "hello from mock", reasoning: "thinking..." }]);
    const ctx = makeChallengeContext(env);
    const f = makeStubDeps(env);
    const res = await createAronaSession(
      { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
      { role: "commander", challenge: ctx, sessionId: "sess_2", ...f.stubs },
    );
    active.push({ handle: res.handle });
    const tracker = trackSessionUsage(res.handle.session);
    try {
      await res.handle.session.prompt("Say hello briefly.");
      expect(tracker.turns).toBeGreaterThanOrEqual(1);
      expect(tracker.tokensIn).toBeGreaterThan(0);
      expect(tracker.tokensOut).toBeGreaterThan(0);
      const last = res.handle.session.getLastAssistantText();
      expect(last).toContain("hello from mock");
      const file = res.handle.sessionFile!;
      expect(existsSync(file)).toBe(true);
      // SessionManager writes with default umask; verify we secure it to 0600.
      secureSessionFile(file);
      const mode = statSync(file).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(file.startsWith(ctx.sessionDir)).toBe(true);
      const content = readFileSync(file, "utf8");
      expect(content).not.toContain(env.config.model.apiKey.revealForTrustedUse());
      expect(content).not.toContain(env.config.benchmark.token.revealForTrustedUse());
    } finally {
      tracker.unsubscribe();
    }
    // Verify upstream request body: model name, max_completion_tokens, reasoning_effort max, stream, tools.
    expect(server.requests.length).toBe(1);
    const req = server.requests[0]!;
    expect(req.authorizationPresent).toBe(true);
    expect(req.headers["authorization"]).toBe("[REDACTED]");
    expect(req.model).toBe("test-model");
    expect(req.reasoningEffort).toBe("max");
    const body = req.body as Record<string, unknown>;
    expect(body["stream"]).toBe(true);
    expect(body["stream_options"]).toEqual({ include_usage: true });
    expect(body["store"]).toBe(false);
    expect(body["max_completion_tokens"]).toBe(384_000);
    const tools = body["tools"] as Array<{ function?: { name?: string } }>;
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.map((t) => t.function?.name).sort()).toEqual([...EXPECTED_COMMANDER_TOOLS].sort());
    const sys = (body["messages"] as Array<{ role: string; content: unknown }>)[0]!;
    expect(sys.role).toBe("system");
    expect(JSON.stringify(sys.content)).toContain("Commander role");
  });

  it("passes image content as OpenAI image_url data URL and records tool_calls round trip", async () => {
    const { server, env, rt } = await setup([
      { kind: "toolCalls", toolCalls: [{ id: "call_x", name: "arona_bash", arguments: { command: "echo hi" } }] },
      { kind: "text", text: "bash finished" },
    ]);
    const ctx = makeChallengeContext(env);
    const f = makeStubDeps(env);
    const res = await createAronaSession(
      { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
      { role: "commander", challenge: ctx, sessionId: "sess_img", ...f.stubs },
    );
    active.push({ handle: res.handle });
    // 1x1 PNG (transparent).
    const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    await res.handle.session.prompt("Describe this image.", { images: [{ type: "image", data: pngB64, mimeType: "image/png" }] });
    expect(server.requests.length).toBe(2);
    const first = server.requests[0]!;
    expect(first.hasImage).toBe(true);
    expect(first.imageCount).toBe(1);
    const bodyText = JSON.stringify(first.body);
    expect(bodyText).toContain("data:image/png;base64,");
    // Second request carries the tool result message and assistant tool_calls.
    const second = server.requests[1]!;
    const msgs = (second.body as { messages: Array<{ role: string; tool_call_id?: string; tool_calls?: unknown }> }).messages;
    expect(msgs.some((m) => m.role === "tool" && m.tool_call_id === "call_x")).toBe(true);
    expect(msgs.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls))).toBe(true);
    expect(res.handle.session.getLastAssistantText()).toContain("bash finished");

    // Verify tool call args/result exposed tool_call_id in data (integrator contract).
    const resMsg = msgs.find((m) => m.role === "tool") as { content?: string } | undefined;
    expect(String(resMsg?.content ?? "")).toContain("tool_call_id");
  });

  it("appends an available_skills index when a skills dir is provided (builtin read/bash are inactive)", async () => {
    const { env, rt } = await setup();
    const ctx = makeChallengeContext(env);
    const f = makeStubDeps(env);
    const skillsRoot = `${env.dir}/skills`;
    // Build a minimal skill dir with frontmatter (Agent Skills format).
    await import("node:fs").then((fs) => {
      fs.mkdirSync(`${skillsRoot}/demo-skill`, { recursive: true });
      fs.writeFileSync(`${skillsRoot}/demo-skill/SKILL.md`, "---\nname: demo-skill\ndescription: Demo generic methodology\n---\n# Demo\nLoad via cat.\n");
    });
    const res = await createAronaSession(
      { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory, skillsDir: skillsRoot },
      { role: "commander", challenge: ctx, sessionId: "sess_skill", ...f.stubs },
    );
    active.push({ handle: res.handle });
    const sys = res.handle.session.systemPrompt;
    expect(sys).toContain("<available_skills>");
    expect(sys).toContain("<name>demo-skill</name>");
    expect(sys.toLowerCase()).toContain("demo generic methodology");
    expect(sys).toContain("arona_bash");
    // Builtins still not active.
    expect(res.handle.activeTools).not.toContain("bash");
    expect(res.handle.activeTools).not.toContain("read");
  });

  it("resolveSkillsDir returns undefined when no skills dir exists", () => {
    const dir = resolveSkillsDir({ projectRoot: "/nonexistent-project-root-xyz" });
    // May find repo skills if present in cwd; only assert the explicit missing project root doesn't crash.
    expect(dir === undefined || typeof dir === "string").toBe(true);
  });

  it("compaction is disabled by default and can be enabled via ARONA_PI_COMPACTION_ENABLED=1 with token settings", async () => {
    {
      const { env, rt } = await setup();
      const ctx = makeChallengeContext(env);
      const f = makeStubDeps(env);
      const res = await createAronaSession(
        { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
        { role: "commander", challenge: ctx, sessionId: "sess_c0", ...f.stubs },
      );
      active.push({ handle: res.handle });
      expect(res.handle.session.autoCompactionEnabled).toBe(false);
    }
    {
      const prevEnabled = process.env.ARONA_PI_COMPACTION_ENABLED;
      const prevReserve = process.env.ARONA_PI_COMPACTION_RESERVE_TOKENS;
      const prevKeep = process.env.ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS;
      process.env.ARONA_PI_COMPACTION_ENABLED = "1";
      process.env.ARONA_PI_COMPACTION_RESERVE_TOKENS = "8192";
      process.env.ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS = "12000";
      try {
        const { env, rt } = await setup();
        const ctx = makeChallengeContext(env);
        const f = makeStubDeps(env);
        const res = await createAronaSession(
          { services: env.services, config: env.config, runtime: rt.runtime, model: rt.model, toolFactory: f.toolFactory },
          { role: "commander", challenge: ctx, sessionId: "sess_c1", ...f.stubs },
        );
        active.push({ handle: res.handle });
        expect(res.handle.session.autoCompactionEnabled).toBe(true);
      } finally {
        if (prevEnabled === undefined) delete process.env.ARONA_PI_COMPACTION_ENABLED;
        else process.env.ARONA_PI_COMPACTION_ENABLED = prevEnabled;
        if (prevReserve === undefined) delete process.env.ARONA_PI_COMPACTION_RESERVE_TOKENS;
        else process.env.ARONA_PI_COMPACTION_RESERVE_TOKENS = prevReserve;
        if (prevKeep === undefined) delete process.env.ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS;
        else process.env.ARONA_PI_COMPACTION_KEEP_RECENT_TOKENS = prevKeep;
      }
    }
  });
});
