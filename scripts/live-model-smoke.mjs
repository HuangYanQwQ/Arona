#!/usr/bin/env node
/**
 * LIVE_MODEL_PASS smoke (lead-run only; credentials come from process env, never logged).
 *
 *   LLM_API_BASE=... LLM_API_KEY=... LLM_MODEL=... node scripts/live-model-smoke.mjs
 *
 * Verifies through the real Pi 1.11.0 SDK + Arona session factory:
 *   1. model metadata (openai-completions, 1M context, 384K output, thinkingLevel=max)
 *   2. a real model request that invokes the real `arona_bash` tool (stub executor, no sandbox)
 *   3. thinking evidence (thinking blocks or reasoning tokens from usage)
 *   4. vision: generated PNG passed as image content; reply identifies the color
 *   5. negative secret check: key/token never appear in captured transcript/visible output
 *
 * Output is a redacted JSON summary (never prints the key or Authorization header).
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const ROOT = new URL("..", import.meta.url).pathname;
const imp = (p) => import(pathToFileURL(join(ROOT, "dist", p)).href);
const env = process.env;
const missing = ["LLM_API_BASE", "LLM_API_KEY", "LLM_MODEL"].filter((k) => !env[k]);
if (missing.length) {
  console.error("missing env:", missing.join(", "));
  process.exit(2);
}

const { loadConfig } = await imp("config.js");
const { Redactor } = await imp("state/redact.js");
const { Logger } = await imp("logger.js");
const { AronaDb, randomId } = await imp("state/db.js");
const { createAronaModelRuntime } = await imp("agent/provider.js");
const { createAronaSession } = await imp("agent/session-factory.js");
const { createExecRunner } = await imp("tools/exec.js");
const { createEvidenceService } = await imp("tools/evidence.js");
const { createStorageManager } = await imp("state/artifacts.js");
const { createSubmissionGate } = await imp("controller/submission.js");

const tmp = mkdtempSync(join(tmpdir(), "arona-live-smoke-"));
const stateDir = join(tmp, "state");
const workDir = join(tmp, "work");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(workDir, { recursive: true, mode: 0o700 });

// Placeholder benchmark vars: this smoke never touches the benchmark API.
const envForConfig = {
  ...env,
  BENCHMARK_BASE_URL: env.BENCHMARK_BASE_URL || "https://benchmark.example.invalid",
  BENCHMARK_TOKEN: env.BENCHMARK_TOKEN || "placeholder-benchmark-token-not-used",
  ARONA_STATE_DIR: stateDir,
  ARONA_WORKSPACE_DIR: workDir,
  ARONA_ALLOW_NONROOT_DEV: "1",
  ARONA_LOG_LEVEL: "warn",
};
const redactor = new Redactor();
const config = loadConfig(envForConfig, redactor);
const logRecords = [];
const logger = new Logger({ level: "warn", redactor, sink: (r) => logRecords.push(r) });
logger.registerSecrets([config.model.apiKey, config.benchmark.token]);
const db = AronaDb.open(join(stateDir, "state.sqlite"));

const result = {
  ok: false,
  metadata: null,
  bashToolExercise: null,
  thinkingEvidence: null,
  vision: null,
  secretLeak: { checked: true, leaked: false, hits: [] },
  error: null,
};

const keyVal = config.model.apiKey.revealForTrustedUse();
const tokenVal = config.benchmark.token.revealForTrustedUse();
function scanLeak(text, source = "") {
  const hits = [];
  if (text.includes(keyVal)) hits.push("llm_api_key");
  if (text.includes(tokenVal)) hits.push("benchmark_token");
  if (/(?:^|[^A-Za-z0-9_-])sk-(?:ant-)?[A-Za-z0-9_-]{20,}/.test(text)) hits.push("sk-pattern");
  if (/Bearer\s+[A-Za-z0-9._-]{12,}/.test(text)) hits.push("bearer-pattern");
  return hits;
}

// Generated 32x32 red PNG (no external assets).
function makeRedPng(size = 32) {
  const zlib = awaitZlib();
  const w = size, h = size;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 3) + 1 + x * 3;
      raw[o] = 0xff; raw[o + 1] = 0; raw[o + 2] = 0;
    }
  }
  const crcTable = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function awaitZlib() {
  const require = createRequire(import.meta.url);
  return require("node:zlib");
}

let runtimeObj, handle;
try {
  runtimeObj = await createAronaModelRuntime(config, { redactor });
  const { runtime, model } = runtimeObj;
  result.metadata = {
    provider: model.provider,
    id: model.id,
    api: model.api,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    thinkingLevelMapMax: model.thinkingLevelMap?.max ?? null,
    input: model.input,
  };

  // Services for one commander session.
  const runId = "live-" + randomId();
  const challengeId = "live-challenge";
  const ws = join(workDir, challengeId);
  for (const d of ["scratch", "artifacts", "home", "tmp"]) mkdirSync(join(ws, d), { recursive: true, mode: 0o700 });
  const sessionDir = join(stateDir, "sessions");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const logsDir = join(stateDir, "logs", challengeId);
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  // Stub arona-exec script: runs bash in a temp cwd with env passed by tool layer.
  const fakeExec = join(tmp, "fake-arona-exec.mjs");
  writeFileSync(fakeExec, "#!/usr/bin/env node\n" + String.raw`
import { spawnSync } from "node:child_process";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
const r = spawnSync(req.argv[0], req.argv.slice(1), { cwd: req.cwd, env: req.env ?? {}, encoding: "utf8", timeout: req.timeoutMs, maxBuffer: (req.maxOutputBytes ?? 65536) + 65536 });
const stdout = r.stdout ?? ""; const stderr = r.stderr ?? ""; const max = req.maxOutputBytes ?? 65536;
console.log(JSON.stringify({ schemaVersion: 1, requestId: req.requestId, ok: r.status === 0 && !r.error, exitCode: r.status ?? null, signal: r.signal ?? null, timedOut: r.error?.code === "ETIMEDOUT", durationMs: 1, stdout: stdout.slice(0, max), stderr: stderr.slice(0, max), stdoutTruncated: stdout.length > max, stderrTruncated: stderr.length > max, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) }));
` + "\n", { mode: 0o755 });
  chmodSync(fakeExec, 0o755);

  const services = { config, db, logger, redactor, benchmark: null, runId };
  // Minimal benchmark stub (never called by this smoke; submission gate would need it only on submit).
  const executor = createExecRunner({ binaryPath: fakeExec, config, logger, allowNonRootDev: true });
  const evidence = createEvidenceService({ services, redactor });
  const storage = createStorageManager({ services });
  const submission = createSubmissionGate({ services, evidence });

  const challengeCtx = {
    runId,
    challengeId,
    challenge: { uniqueCode: "live-smoke", name: "Live smoke", rawPublic: {}, isCompleted: false, flagsTotal: null, flagsCorrect: null, containerStatus: null, addresses: [] },
    workspace: { root: ws, scratch: join(ws, "scratch"), artifacts: join(ws, "artifacts"), home: join(ws, "home"), tmp: join(ws, "tmp"), logs: logsDir },
    sessionDir,
    deadlineMs: Date.now() + 300_000,
    toolUid: process.geteuid ? process.geteuid() : 20001,
    toolGid: process.getegid ? process.getegid() : 20001,
  };
  let finishCalled = false;
  handle = await createAronaSession({ services, config, runtime, model }, {
    role: "commander",
    challenge: challengeCtx,
    sessionId: randomId("sess-"),
    executor, evidence, submission, storage,
    agentDirRoot: join(tmp, "agentdir"),
    onFinish: () => { finishCalled = true; },
  });
  const session = handle.session;
  const events = [];
  let toolStarted = false, toolEnded = false, toolResultText = "";
  let sawThinking = false, reasoningTokens = 0, usageIn = 0, usageOut = 0;
  handle.unsubscribe?.();
  session.subscribe((ev) => {
    events.push(ev.type);
    if (ev.type === "tool_execution_start" && ev.toolName === "arona_bash") toolStarted = true;
    if (ev.type === "tool_execution_end" && ev.toolName === "arona_bash") {
      toolEnded = true;
      try { toolResultText = JSON.stringify(ev.result ?? {}).slice(0, 2000); } catch { toolResultText = ""; }
    }
    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const a = ev.assistantMessageEvent;
      if (a.type === "thinking_start" || a.type === "thinking_delta" || a.type === "thinking_end") sawThinking = true;
    }
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const u = ev.message.usage;
      if (u) { usageIn += u.input ?? 0; usageOut += u.output ?? 0; reasoningTokens += u.reasoning ?? 0; }
      try { const blocks = ev.message.content ?? []; if (Array.isArray(blocks) && blocks.some((b) => b && b.type === "thinking")) sawThinking = true; } catch {}
    }
  });

  // --- Tool-call exercise ---
  const promptText = 'Use the arona_bash tool to run exactly: echo LIVE_SMOKE_TOOL_OK. Then tell me the exact output words. Do not call task_finish.';
  await session.prompt(promptText);
  const toolReply = session.getLastAssistantText() ?? "";
  result.bashToolExercise = {
    toolStarted, toolEnded,
    toolCallSucceeded: /LIVE_SMOKE_TOOL_OK/.test(toolResultText),
    replyMentionsOutput: /LIVE_SMOKE_TOOL_OK/.test(toolReply),
    reply: toolReply.slice(0, 300),
  };

  // --- Vision exercise (new message in same session) ---
  // Two attempts: the second retries with a larger 64x64 image if the first reply is not red,
  // because model nondeterminism on tiny 32x32 images can misreport.
  const colors = new Set();
  let visionReply = "";
  let identifiedRed = false;
  for (let attempt = 1; attempt <= 2 && !identifiedRed; attempt++) {
    const png = makeRedPng(attempt === 1 ? 32 : 128);
    await session.prompt("The attached image is a solid color. What single English color fills this image? Answer with one word only.", {
      images: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
    });
    visionReply = session.getLastAssistantText() ?? "";
    colors.add(visionReply.trim().slice(0, 40));
    identifiedRed = /\bred\b/i.test(visionReply);
  }
  result.vision = { attempts: colors.size, replies: [...colors], identifiedRed };

  result.thinkingEvidence = {
    sawThinkingBlocks: sawThinking,
    reasoningTokens,
    usage: { input: usageIn, output: usageOut, reasoning: reasoningTokens },
    finishCalled,
    turns: events.filter((t) => t === "turn_end").length,
  };

  // Transcript + event leakage checks (never print raw content).
  const sessionFile = handle.sessionFile ?? session.sessionFile;
  let transcriptText = "";
  if (sessionFile && existsSync(sessionFile)) transcriptText = readFileSync(sessionFile, "utf8");
  const logText = JSON.stringify(logRecords);
  const visibleText = JSON.stringify(result);
  const hits = [...new Set([...scanLeak(transcriptText, "transcript"), ...scanLeak(logText, "logs"), ...scanLeak(visibleText, "visible"), ...scanLeak(toolResultText, "tool")])];
  result.secretLeak = { checked: true, leaked: hits.length > 0, hits };
  result.ok = Boolean(
    result.metadata?.api === "openai-completions" &&
    result.metadata?.contextWindow === config.model.contextWindow &&
    result.metadata?.maxTokens === config.model.maxTokens &&
    toolStarted && toolEnded &&
    result.bashToolExercise.toolCallSucceeded &&
    result.vision.identifiedRed &&
    result.secretLeak.leaked === false
  );
} catch (e) {
  result.error = redactor.redactString(e instanceof Error ? e.message : String(e)).slice(0, 500);
  result.ok = false;
} finally {
  try { handle?.session?.dispose?.(); } catch {}
  try { await runtimeObj?.dispose?.(); } catch {}
  try { db.close(); } catch {}
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

const out = redactor.redactValue(result);
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exit(result.ok ? 0 : 1);
