/**
 * Real CLI `run` integration against local mock OpenAI SSE + mock benchmark server + self-built lab
 * + fake arona-exec script. Exercises the integrated agent layer (Worker B) with real tools (Worker A)
 * and real submission gate/scheduler/report (Worker C), with zero network/credentials.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createMockOpenAIServer, type RecordedChatRequest, type ScriptedReply } from "../../src/mock/openai-server.js";
import { createMockBenchmarkServer } from "../mock/benchmark-server.js";

const ROOT = process.cwd();
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });
}

describe("CLI run integration (mock model + mock benchmark + lab + fake exec)", () => {
  let dir: string;
  let bench: Awaited<ReturnType<typeof createMockBenchmarkServer>>;
  let labServer: Server;
  let labUrl: string;
  let model: Awaited<ReturnType<typeof createMockOpenAIServer>>;
  let fakeExec: string;
  let labFlag = "";

  // Conversation stage is derived from message count for determinism.
  const script = (req: RecordedChatRequest): ScriptedReply => {
    const body = req.body as { messages?: Array<Record<string, unknown>> } | undefined;
    const messages = body?.messages ?? [];
    const last = messages[messages.length - 1] ?? {};
    const toolMsgs = messages.filter((m) => m.role === "tool");
    if (last.role === "user") {
      return {
        kind: "toolCalls",
        text: "Looking for interesting files in the lab.",
        toolCalls: [{ name: "arona_bash", arguments: { command: `curl -sS --max-time 10 ${labUrl}/flag.txt` } }],
      };
    }
    if (toolMsgs.length === 1) {
      const content = typeof toolMsgs[0]?.content === "string" ? (toolMsgs[0]!.content as string) : JSON.stringify(toolMsgs[0]?.content ?? "");
      const m = /\\"tool_call_id\\":\\"([^\\"]+)\\"/.exec(content) ?? /"tool_call_id":"([^"]+)"/.exec(content);
      const tcId = m ? m[1]! : "";
      return {
        kind: "toolCalls",
        text: "Recording evidence from the command output.",
        toolCalls: [{ name: "arona_record_evidence", arguments: { kind: "command_output", source_tool_call_id: tcId, confidence: "observed", note: "flag observed via curl" } }],
      };
    }
    if (toolMsgs.length === 2) {
      const content = typeof toolMsgs[1]?.content === "string" ? (toolMsgs[1]!.content as string) : JSON.stringify(toolMsgs[1]?.content ?? "");
      const em = /"evidence_ids":\["([^"]+)"\]/.exec(content) ?? /evidence_ids[^a-z0-9]+([a-z0-9-]+)/i.exec(content);
      const evId = em ? em[1]! : "";
      return {
        kind: "toolCalls",
        text: "Submitting candidate flag with evidence.",
        toolCalls: [{ name: "arona_submit_flag", arguments: { candidate: labFlag, evidence_ids: evId ? [evId] : [], rationale: "curl output of lab flag file" } }],
      };
    }
    return { kind: "toolCalls", text: "Task complete.", toolCalls: [{ name: "arona_task_finish", arguments: { status: "completed", summary: "Flag accepted from lab." } }] };
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "arona-cli-run-"));
    labFlag = "arona{cli_run_integration_placeholder_flag}";
    labServer = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/robots.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("User-agent: *\nDisallow: /flag.txt\n");
      } else if (url === "/flag.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(labFlag + "\n");
      } else {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><a href='/flag.txt'>hidden notes</a></body></html>");
      }
    });
    await new Promise<void>((r) => labServer.listen(0, "127.0.0.1", () => r()));
    const labPort = (labServer.address() as { port: number }).port;
    labUrl = `http://127.0.0.1:${labPort}`;

    fakeExec = join(dir, "fake-arona-exec.mjs");
    writeFileSync(fakeExec, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
const r = spawnSync(req.argv[0], req.argv.slice(1), { cwd: req.cwd, env: req.env ?? {}, encoding: "utf8", timeout: req.timeoutMs, maxBuffer: (req.maxOutputBytes ?? 65536) + 65536 });
const stdout = r.stdout ?? "";
const stderr = r.stderr ?? "";
const max = req.maxOutputBytes ?? 65536;
const out = { schemaVersion: 1, requestId: req.requestId, ok: r.status === 0 && !r.error, exitCode: r.status ?? null, signal: r.signal ?? null, timedOut: r.error?.code === "ETIMEDOUT", durationMs: 1, stdout: stdout.slice(0, max), stderr: stderr.slice(0, max), stdoutTruncated: stdout.length > max, stderrTruncated: stderr.length > max, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) };
process.stdout.write(JSON.stringify(out) + "\n");
`, { mode: 0o755 });
    chmodSync(fakeExec, 0o755);

    bench = await createMockBenchmarkServer({
      prefix: "/openapi/v1",
      token: "cli-run-bench-token-placeholder",
      startAddress: labUrl,
      submitFlags: { cli_e2e_challenge: labFlag },
      submitMode: "explicit-accepted",
      challenges: [
        {
          unique_code: "cli_e2e_challenge",
          name: "CLI E2E lab",
          description: "Self-built generic lab for CLI run integration.",
          flag_count: 1,
          correct_flag_count: 0,
          is_completed: false,
        },
      ],
    });
    model = await createMockOpenAIServer({ script: script as never });
  });

  afterAll(async () => {
    try { await bench.stop(); } catch {}
    try { await new Promise<void>((r) => labServer.close(() => r())); } catch {}
    try { await model.stop(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs end-to-end and completes the challenge, with no secret/flag leaks", async () => {
    const stateDir = join(dir, "state");
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      BENCHMARK_BASE_URL: bench.url,
      BENCHMARK_TOKEN: "cli-run-bench-token-placeholder",
      LLM_API_BASE: model.url,
      LLM_API_KEY: "cli-run-llm-key-placeholder-0000",
      LLM_MODEL: "cli-run-model",
      LLM_REASONING_EFFORT: "max",
      ARONA_STATE_DIR: stateDir,
      ARONA_WORKSPACE_DIR: join(stateDir, "work"),
      ARONA_ALLOW_NONROOT_DEV: "1",
      ARONA_EXEC_BIN: fakeExec,
      ARONA_LOG_LEVEL: "warn",
      ARONA_RUN_TIMEOUT_SECONDS: "120",
    };
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(TSX, ["src/index.ts", "run"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("exit", (code) => resolve({ code, stdout: out, stderr: err }));
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 90_000);
    });
    const combined = res.stdout + "\n" + res.stderr;
    expect(res.code).toBe(0);
    expect(combined).not.toContain("cli-run-bench-token-placeholder");
    expect(combined).not.toContain("cli-run-llm-key-placeholder-0000");
    expect(combined).not.toContain(labFlag);
    expect(combined).not.toMatch(/Bearer\s+[A-Za-z0-9]/);
    // Report written
    const reportDir = join(stateDir, "runs");
    expect(existsSync(reportDir)).toBe(true);
    // Model saw reasoning_effort=max and tool calls
    expect(model.requests.length).toBeGreaterThan(3);
    expect(model.requests.some((r) => r.reasoningEffort === "max")).toBe(true);
    // Benchmark received start, submit, close
    const urls = bench.requests.map((r) => r.path);
    expect(urls.some((u) => u.includes("/challenges/start"))).toBe(true);
    expect(urls.some((u) => u.includes("/challenges/submit"))).toBe(true);
    expect(urls.some((u) => u.includes("/challenges/close"))).toBe(true);
  }, 100_000);
});
