/**
 * Integrated mock E2E (worker-B sandbox): real Pi sessions + deterministic mock OpenAI SSE
 * server + REAL tool layer (worker-A src/tools/index.ts) + REAL submission gate
 * (worker-C src/controller/submission.ts) + REAL SQLite + real BenchmarkClient talking to an
 * inline mock benchmark API + self-built web lab + fake arona-exec script.
 *
 * Skipped gracefully if the peer worker modules are not present in this sandbox.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { resolve, join } from "node:path";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { loadConfig, type AronaConfig } from "../../src/config.js";
import { Logger, type LogRecord } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { AronaDb } from "../../src/state/db.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import { Scheduler } from "../../src/controller/scheduler.js";
import { createCommanderRunner } from "../../src/agent/commander.js";
import { createMockOpenAIServer, type RecordedChatRequest, type ScriptedReply, type MockOpenAIServer } from "../../src/mock/openai-server.js";
import { createMockBenchmarkServer, type MockBenchmarkServer } from "../../src/agent/mock-benchmark.js";
import { startWebLab, type WebLabServer } from "../fixtures/labs/web-lab/server.js";
import { loadPeerModules, type PeerModules } from "../helpers/peer-imports.js";
import { makeTempRoot, type TempRoot } from "../helpers/temp-root.js";
import type { AronaServices } from "../../src/contracts.js";

const LLM_KEY = "mock-llm-key-placeholder-e2e-0000000000";
const BENCH_TOKEN = "worker-b-e2e-bench-token-placeholder";
const FAKE_EXEC = resolve(process.cwd(), "tests", "scripts", "fake-arona-exec.mjs");

let peer: PeerModules;
let haveRealTools = false;

beforeAll(async () => {
  peer = await loadPeerModules();
  haveRealTools = Boolean(peer.buildTools && peer.createEvidenceService && peer.createSubmissionGate && peer.createStorageManager && peer.createExecRunner);
});

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p === "object" ? String((p as { text?: unknown }).text ?? "") : "")).join("\n");
  }
  return "";
}
function parseJson(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return {};
}
function isSpecialist(req: RecordedChatRequest): boolean {
  const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
  return msgText(msgs[0]?.content ?? "").includes("Specialist role");
}
function toolsSeen(req: RecordedChatRequest): string[] {
  const msgs = (req.body as { messages?: Array<{ role: string; tool_calls?: Array<{ function?: { name?: string } }> }> }).messages ?? [];
  const names: string[] = [];
  for (const m of msgs) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) names.push(tc.function?.name ?? "");
  }
  return names;
}
function collectEvidenceIds(req: RecordedChatRequest): string[] {
  const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.role !== "tool") continue;
    const parsed = parseJson(msgText(m.content));
    const arr = parsed["evidence_ids"];
    if (Array.isArray(arr)) for (const x of arr) if (typeof x === "string") ids.add(x);
    const data = parsed["data"] as Record<string, unknown> | undefined;
    if (typeof data?.["evidence_id"] === "string") ids.add(data["evidence_id"] as string);
  }
  return [...ids];
}
function lastBashCallId(req: RecordedChatRequest): string | undefined {
  const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "tool") {
      const parsed = parseJson(msgText(m.content));
      const data = parsed["data"] as Record<string, unknown> | undefined;
      if (typeof data?.["tool_call_id"] === "string") return data["tool_call_id"] as string;
    }
  }
  return undefined;
}

describe("integrated mock E2E (real tools + real Pi sessions + mock servers)", () => {
  it(
    "completes a self-built web lab challenge end to end",
    async () => {
      if (!haveRealTools) {
        // The lead's merged repo has these modules directly under src/tools etc.; skip only if truly absent.
        console.warn("[e2e] peer modules unavailable; skipping integrated e2e");
        return;
      }
      const root: TempRoot = makeTempRoot("arona-e2e-");
      const stateDir = join(root.dir, "state");
      const workDir = join(root.dir, "work");
      const lab: WebLabServer = await startWebLab();
      let bench: MockBenchmarkServer | undefined;
      let model: MockOpenAIServer | undefined;
      let db: AronaDb | undefined;
      let runner: ReturnType<typeof createCommanderRunner> | undefined;
      try {
        bench = await createMockBenchmarkServer({
          token: BENCH_TOKEN,
          challenges: [
            {
              uniqueCode: "web_lab_1",
              name: "Self-built Web Lab",
              description: "Inspect the local web service and retrieve the flag.",
              flag: lab.flag,
              labAddress: lab.url,
              flagsTotal: 1,
            },
          ],
        });

        let commanderTurn = 0;
        const specialistObservations: Array<{ tools: string[] }> = [];
        model = await createMockOpenAIServer(async (req: RecordedChatRequest): Promise<ScriptedReply> => {
          const msgs = (req.body as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
          const toolNames = ((req.body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map((t) => t.function?.name ?? "");
          if (isSpecialist(req)) {
            specialistObservations.push({ tools: toolNames });
            const last = msgs[msgs.length - 1]!;
            if (last.role === "user") {
              return { kind: "toolCalls", toolCalls: [{ id: "spec_bash_1", name: "arona_bash", arguments: { command: `curl -s ${lab.url}/robots.txt; echo; curl -s ${lab.url}/flag.txt`, timeout_s: 20 } }] };
            }
            const seen = toolsSeen(req);
            if (!seen.includes("arona_record_evidence")) {
              const cid = lastBashCallId(req) ?? "spec_bash_1";
              return { kind: "toolCalls", toolCalls: [{ id: "spec_ev_1", name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: cid, note: "verifier re-read flag" } }] };
            }
            return { kind: "text", text: "Verifier: flag.txt content re-read and evidence recorded; candidate matches." };
          }
          commanderTurn += 1;
          if (commanderTurn === 1) {
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_bash_1", name: "arona_bash", arguments: { command: `curl -s ${lab.url}/robots.txt; echo; curl -s ${lab.url}/flag.txt`, timeout_s: 20 } }] };
          }
          const seen = toolsSeen(req);
          if (!seen.includes("arona_record_evidence")) {
            const cid = lastBashCallId(req) ?? "cmd_bash_1";
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_ev_1", name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: cid, note: "robots + flag.txt" } }] };
          }
          if (!seen.includes("arona_delegate")) {
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_del_1", name: "arona_delegate", arguments: { role: "verifier", task: `Independently verify the flag from ${lab.url}/flag.txt and record evidence.`, context_hint: "Candidate retrieved from /flag.txt." } }] };
          }
          if (!seen.includes("arona_delegate_wait")) {
            // Find job id from the delegate tool result.
            let jobId = "";
            for (const m of msgs) {
              if (m.role !== "tool") continue;
              const parsed = parseJson(msgText(m.content));
              const data = parsed["data"] as Record<string, unknown> | undefined;
              if (typeof data?.["job_id"] === "string") jobId = data["job_id"] as string;
            }
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_wait_1", name: "arona_delegate_wait", arguments: { job_id: jobId, timeout_s: 30 } }] };
          }
          if (!seen.includes("arona_submit_flag")) {
            const ids = collectEvidenceIds(req);
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_submit_1", name: "arona_submit_flag", arguments: { candidate: lab.flag, evidence_ids: ids, rationale: "flag.txt on the lab returned the candidate; verifier re-read it.", confirmed_by_verifier: true } }] };
          }
          if (!seen.includes("arona_task_finish")) {
            return { kind: "toolCalls", toolCalls: [{ id: "cmd_finish_1", name: "arona_task_finish", arguments: { status: "completed", summary: "Accepted flag; verified by specialist." } }] };
          }
          return { kind: "text", text: "done" };
        });

        const redactor = new Redactor();
        const envMap: Record<string, string> = {
          BENCHMARK_BASE_URL: bench.url,
          BENCHMARK_TOKEN: BENCH_TOKEN,
          LLM_API_BASE: model.url,
          LLM_API_KEY: LLM_KEY,
          LLM_MODEL: "e2e-mock-model",
          LLM_REASONING_EFFORT: "max",
          ARONA_STATE_DIR: stateDir,
          ARONA_WORKSPACE_DIR: workDir,
          ARONA_RUN_TIMEOUT_SECONDS: "90",
          ARONA_TASK_CONCURRENCY: "1",
          ARONA_SPECIALIST_CONCURRENCY: "1",
          ARONA_COMMAND_TIMEOUT_SECONDS: "20",
          ARONA_MAX_OUTPUT_BYTES: "65536",
          ARONA_PER_TASK_STORAGE_MB: "64",
          ARONA_TOTAL_STORAGE_MB: "256",
          ARONA_LOG_LEVEL: "debug",
          ARONA_ALLOW_NONROOT_DEV: "1",
        };
        const config: AronaConfig = loadConfig(envMap, redactor);
        const logs: LogRecord[] = [];
        const logger = new Logger({ level: "debug", redactor, sink: (r) => logs.push(r) });
        db = AronaDb.open(join(stateDir, "state.db"));
        const runId = "run_e2e";
        const benchmark = new BenchmarkClient({ baseUrl: config.benchmark.baseUrl, token: config.benchmark.token, apiPrefix: config.benchmark.apiPrefix, requestTimeoutMs: 10_000, maxRetries: 1, retryBaseMs: 5 });
        const services: AronaServices = { config, db, logger, redactor, benchmark, runId };
        // Wire real tool layer with fake exec script.
        process.env.ARONA_EXEC_BIN = FAKE_EXEC;
        runner = createCommanderRunner({
          services,
          config,
          logger,
          toolFactory: peer.buildTools!,
          execRunnerFactory: () => peer.createExecRunner!({ binaryPath: FAKE_EXEC, config, logger, allowNonRootDev: true }),
          evidenceFactory: () => peer.createEvidenceService!({ services }),
          submissionFactory: (_ctx, ev) => peer.createSubmissionGate!({ services, evidence: ev }),
          storageFactory: () => peer.createStorageManager!({ services }),
        });
        const scheduler = new Scheduler({ config, db, logger, benchmark, commander: runner, runId });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 60_000);
        let runResult;
        try {
          runResult = await scheduler.run(ac.signal);
        } finally {
          clearTimeout(timer);
        }
        expect(runResult.status).toBe("completed");
        expect(runResult.tasks.length).toBe(1);
        expect(runResult.tasks[0]!.status).toBe("completed");
        expect(runResult.tasks[0]!.flagsAccepted).toBe(1);
        expect(runResult.tasks[0]!.flagsSubmitted).toBe(1);
        // Benchmark side.
        expect(bench.state.started).toEqual(["web_lab_1"]);
        expect(bench.state.submits.length).toBe(1);
        expect(bench.state.submits[0]!.accepted).toBe(true);
        expect(bench.state.closed).toEqual(["web_lab_1"]);
        expect(bench.requests.every((r) => r.tokenValid)).toBe(true);
        // DB: accept, evidence, sessions, job.
        const chRow = db.listChallenges(runId)[0]!;
        // Scheduler transitions completed -> CLOSING -> CLOSED in finally.
        expect(["COMPLETED", "CLOSING", "CLOSED"]).toContain(chRow.status);
        expect(chRow.flags_correct).toBe(1);
        expect(chRow.closed_at).toBeTruthy();
        const subRow = db.prepare("SELECT challenge_id FROM submissions").get() as { challenge_id: string } | undefined;
        expect(subRow).toBeTruthy();
        const subs = db.listSubmissions(subRow!.challenge_id);
        expect(subs.length).toBe(1);
        expect(subs[0]!.inferred_result).toBe("accepted");
        const evRows = db.prepare("SELECT * FROM evidence").all() as Array<{ id: string; kind: string; source: string }>;
        expect(evRows.length).toBeGreaterThanOrEqual(2); // commander + verifier
        const jobs = db.prepare("SELECT * FROM jobs").all() as Array<{ status: string; role: string }>;
        expect(jobs.length).toBe(1);
        expect(jobs[0]!.role).toBe("verifier");
        expect(jobs[0]!.status).toBe("done");
        const sessions = db.prepare("SELECT role, status, pi_session_path, tokens_in FROM sessions").all() as Array<{ role: string; status: string; pi_session_path: string | null; tokens_in: number }>;
        expect(sessions.filter((s) => s.role === "commander").length).toBe(1);
        expect(sessions.filter((s) => s.role === "specialist").length).toBe(1);
        expect(sessions.every((s) => s.status === "completed")).toBe(true);
        // Session files under stateDir/sessions, mode 0600, no secrets inside.
        for (const s of sessions) {
          expect(s.pi_session_path).toBeTruthy();
          expect(existsSync(s.pi_session_path!)).toBe(true);
          expect(s.pi_session_path!.startsWith(join(stateDir, "sessions"))).toBe(true);
          expect(statSync(s.pi_session_path!).mode & 0o777).toBe(0o600);
          const content = readFileSync(s.pi_session_path!, "utf8");
          expect(content).not.toContain(LLM_KEY);
          expect(content).not.toContain(BENCH_TOKEN);
        }
        // Specialist never received submit/delegate/finish tools.
        for (const so of specialistObservations) {
          expect(so.tools).not.toContain("arona_submit_flag");
          expect(so.tools).not.toContain("arona_delegate");
          expect(so.tools).not.toContain("arona_task_finish");
        }
        expect(specialistObservations.length).toBeGreaterThanOrEqual(1);
        // Upstream model requests: tool allowlist exact for commander, no builtins, reasoning max.
        const first = model.requests[0]!;
        const upstreamTools = ((first.body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map((t) => t.function?.name ?? "").sort();
        expect(upstreamTools).toEqual([...(peer.COMMANDER_TOOL_NAMES ?? [])].sort());
        for (const b of ["bash", "read", "write", "edit"]) expect(upstreamTools).not.toContain(b);
        expect(first.reasoningEffort).toBe("max");
        expect((first.body as { max_completion_tokens?: number }).max_completion_tokens).toBe(384_000);
        expect(first.headers["authorization"]).toBe("[REDACTED]");
        // Logs contain no secrets and no raw flag/candidate plaintext.
        const logsText = JSON.stringify(logs);
        expect(logsText).not.toContain(LLM_KEY);
        expect(logsText).not.toContain(BENCH_TOKEN);
        expect(logsText).not.toContain(lab.flag);
      } finally {
        try {
          await runner?.dispose?.();
        } catch {
          /* ignore */
        }
        try {
          await model?.stop();
        } catch {
          /* ignore */
        }
        try {
          await bench?.stop();
        } catch {
          /* ignore */
        }
        try {
          await lab.stop();
        } catch {
          /* ignore */
        }
        try {
          db?.close();
        } catch {
          /* ignore */
        }
        root.cleanup();
      }
    },
    120_000,
  );
});
