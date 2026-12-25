/**
 * Two challenges run concurrently through the Scheduler (taskConcurrency=2) on a shared
 * commander runner/model runtime, using real tools + real submission gate + mock model/benchmark
 * + fake exec. Verifies per-challenge isolation (evidence/submission ids are challenge-scoped)
 * and that both complete.
 */
import { describe, it, expect } from "vitest";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { loadConfig, type AronaConfig } from "../../src/config.js";
import { Logger } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import { AronaDb } from "../../src/state/db.js";
import { BenchmarkClient } from "../../src/benchmark/client.js";
import { Scheduler } from "../../src/controller/scheduler.js";
import { createCommanderRunner } from "../../src/agent/commander.js";
import { createMockOpenAIServer, type RecordedChatRequest, type ScriptedReply } from "../../src/mock/openai-server.js";
import { createMockBenchmarkServer } from "../../src/agent/mock-benchmark.js";
import { startWebLab, type WebLabServer } from "../fixtures/labs/web-lab/server.js";
import { loadPeerModules } from "../helpers/peer-imports.js";
import { makeTempRoot } from "../helpers/temp-root.js";
import type { AronaServices } from "../../src/contracts.js";

const LLM_KEY = "mock-llm-key-placeholder-conc-000000000";
const BENCH_TOKEN = "worker-b-conc-bench-token-placeholder";
const FAKE_EXEC = resolve(process.cwd(), "tests", "scripts", "fake-arona-exec.mjs");

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" ? String((p as { text?: unknown }).text ?? "") : "")).join("\n");
  return "";
}
function parseJson(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* ignore */ }
  return {};
}
function isSpecialist(req: RecordedChatRequest): boolean {
  const msgs = (req.body as { messages?: Array<{ content?: unknown }> }).messages ?? [];
  return msgText(msgs[0]?.content ?? "").includes("Specialist role");
}
function toolsSeen(req: RecordedChatRequest): string[] {
  const msgs = (req.body as { messages?: Array<{ role?: string; tool_calls?: Array<{ function?: { name?: string } }> }> }).messages ?? [];
  const names: string[] = [];
  for (const m of msgs) if (m.role === "assistant" && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) names.push(tc.function?.name ?? "");
  return names;
}
function collectEvidenceIds(req: RecordedChatRequest): string[] {
  const msgs = (req.body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.role !== "tool") continue;
    const p = parseJson(msgText(m.content));
    const arr = p["evidence_ids"];
    if (Array.isArray(arr)) for (const x of arr) if (typeof x === "string") ids.add(x);
    const data = p["data"] as Record<string, unknown> | undefined;
    if (typeof data?.["evidence_id"] === "string") ids.add(data["evidence_id"] as string);
  }
  return [...ids];
}
function lastBashCallId(req: RecordedChatRequest): string | undefined {
  const msgs = (req.body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== "tool") continue;
    const p = parseJson(msgText(m.content));
    const data = p["data"] as Record<string, unknown> | undefined;
    if (typeof data?.["tool_call_id"] === "string") return data["tool_call_id"] as string;
  }
  return undefined;
}
function userText(req: RecordedChatRequest): string {
  const msgs = (req.body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
  for (const m of msgs) if (m.role === "user") return msgText(m.content);
  return "";
}

describe("scheduler concurrency + isolation (2 challenges)", () => {
  it("runs two challenges in parallel and isolates evidence/submissions per challenge", async () => {
    if (!existsSync(FAKE_EXEC)) return;
    const peer = await loadPeerModules();
    if (!peer.buildTools || !peer.createEvidenceService || !peer.createSubmissionGate || !peer.createStorageManager || !peer.createExecRunner) return;

    const root = makeTempRoot("arona-conc-");
    const labs: WebLabServer[] = [];
    let bench: Awaited<ReturnType<typeof createMockBenchmarkServer>> | undefined;
    let model: Awaited<ReturnType<typeof createMockOpenAIServer>> | undefined;
    let db: AronaDb | undefined;
    let runner: ReturnType<typeof createCommanderRunner> | undefined;
    try {
      labs.push(await startWebLab(), await startWebLab());
      const [labA, labB] = labs as [WebLabServer, WebLabServer];
      bench = await createMockBenchmarkServer({
        token: BENCH_TOKEN,
        challenges: [
          { uniqueCode: "web_a", name: "Lab A", description: "First lab", flag: labA.flag, labAddress: labA.url, flagsTotal: 1 },
          { uniqueCode: "web_b", name: "Lab B", description: "Second lab", flag: labB.flag, labAddress: labB.url, flagsTotal: 1 },
        ],
      });
      const labByUrl: Record<string, { flag: string; url: string }> = { [labA.url]: { flag: labA.flag, url: labA.url }, [labB.url]: { flag: labB.flag, url: labB.url } };
      let specialistCount = 0;

      model = await createMockOpenAIServer(async (req: RecordedChatRequest): Promise<ScriptedReply> => {
        const user = userText(req);
        const urlMatch = /https?:\/\/127\.0\.0\.1:\d+/.exec(user);
        const lab = urlMatch ? labByUrl[urlMatch[0]] : undefined;
        if (!lab) return { kind: "text", text: "no lab url" };
        if (isSpecialist(req)) {
          specialistCount += 1;
          return { kind: "text", text: "specialist helper done" };
        }
        const seen = toolsSeen(req);
        if (!seen.includes("arona_bash")) return { kind: "toolCalls", toolCalls: [{ id: `bash_${req.index}`, name: "arona_bash", arguments: { command: `curl -s ${lab.url}/flag.txt`, timeout_s: 20 } }] };
        if (!seen.includes("arona_record_evidence")) {
          const cid = lastBashCallId(req) ?? "bash_1";
          return { kind: "toolCalls", toolCalls: [{ id: `ev_${req.index}`, name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: cid, note: "lab flag" } }] };
        }
        if (!seen.includes("arona_submit_flag")) {
          const ids = collectEvidenceIds(req);
          return { kind: "toolCalls", toolCalls: [{ id: `sub_${req.index}`, name: "arona_submit_flag", arguments: { candidate: lab.flag, evidence_ids: ids, rationale: "flag from lab", confirmed_by_verifier: false } }] };
        }
        if (!seen.includes("arona_task_finish")) {
          return { kind: "toolCalls", toolCalls: [{ id: `fin_${req.index}`, name: "arona_task_finish", arguments: { status: "completed", summary: "done" } }] };
        }
        return { kind: "text", text: "fin" };
      });

      const redactor = new Redactor();
      const config: AronaConfig = loadConfig({
        BENCHMARK_BASE_URL: bench.url,
        BENCHMARK_TOKEN: BENCH_TOKEN,
        LLM_API_BASE: model.url,
        LLM_API_KEY: LLM_KEY,
        LLM_MODEL: "conc-model",
        ARONA_STATE_DIR: join(root.dir, "state"),
        ARONA_WORKSPACE_DIR: join(root.dir, "work"),
        ARONA_RUN_TIMEOUT_SECONDS: "90",
        ARONA_TASK_CONCURRENCY: "2",
        ARONA_SPECIALIST_CONCURRENCY: "1",
        ARONA_LOG_LEVEL: "silent",
        ARONA_ALLOW_NONROOT_DEV: "1",
      }, redactor);
      const logger = new Logger({ level: "silent", redactor });
      db = AronaDb.open(join(root.dir, "state", "state.db"));
      const runId = "run_conc";
      const benchmark = new BenchmarkClient({ baseUrl: config.benchmark.baseUrl, token: config.benchmark.token, apiPrefix: config.benchmark.apiPrefix, requestTimeoutMs: 10_000, maxRetries: 1, retryBaseMs: 5 });
      const services: AronaServices = { config, db, logger, redactor, benchmark, runId };
      runner = createCommanderRunner({
        services,
        config,
        logger,
        toolFactory: peer.buildTools,
        execRunnerFactory: (c) => peer.createExecRunner!({ binaryPath: FAKE_EXEC, config: c.config, logger: c.logger, allowNonRootDev: true }),
        evidenceFactory: (c) => peer.createEvidenceService!({ services: c.services }),
        submissionFactory: (c, ev) => peer.createSubmissionGate!({ services: c.services, evidence: ev }),
        storageFactory: (c) => peer.createStorageManager!({ services: c.services }),
      });
      const scheduler = new Scheduler({ config, db, logger, benchmark, commander: runner, runId });
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 60_000);
      let result;
      try { result = await scheduler.run(ac.signal); } finally { clearTimeout(timer); }
      expect(result.status).toBe("completed");
      expect(result.tasks.length).toBe(2);
      expect(result.tasks.every((t) => t.status === "completed" && t.flagsAccepted === 1)).toBe(true);
      expect(bench.state.started.sort()).toEqual(["web_a", "web_b"]);
      expect(bench.state.closed.sort()).toEqual(["web_a", "web_b"]);
      expect(bench.state.submits.length).toBe(2);
      expect(bench.state.submits.every((s) => s.accepted)).toBe(true);
      // Each challenge has its own evidence + submission rows; no cross-challenge mixing.
      const subs = db.prepare("SELECT challenge_id, evidence_ids_json FROM submissions").all() as Array<{ challenge_id: string; evidence_ids_json: string }>;
      expect(subs.length).toBe(2);
      const ids = new Set(subs.map((s) => s.challenge_id));
      expect(ids.size).toBe(2);
      for (const s of subs) {
        const evIds: string[] = JSON.parse(s.evidence_ids_json);
        expect(evIds.length).toBeGreaterThanOrEqual(1);
        for (const id of evIds) {
          const row = db.getEvidence(s.challenge_id, id) as { id: string } | undefined;
          expect(row).toBeTruthy();
        }
      }
      const sessions = db.prepare("SELECT challenge_id, role, status FROM sessions").all() as Array<{ challenge_id: string; role: string; status: string }>;
      expect(sessions.filter((s) => s.role === "commander" && s.status === "completed").length).toBe(2);
      // No cross-challenge evidence: evidence rows belong to only 2 distinct challenge ids.
      const evRows = db.prepare("SELECT DISTINCT challenge_id FROM evidence").all() as Array<{ challenge_id: string }>;
      expect(evRows.length).toBe(2);
    } finally {
      try { await runner?.dispose?.(); } catch { /* ignore */ }
      try { await model?.stop(); } catch { /* ignore */ }
      try { await bench?.stop(); } catch { /* ignore */ }
      for (const l of labs) { try { await l.stop(); } catch { /* ignore */ } }
      try { db?.close(); } catch { /* ignore */ }
      root.cleanup();
    }
  }, 120_000);
});
