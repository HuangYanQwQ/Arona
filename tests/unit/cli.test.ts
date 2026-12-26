import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");
const TSX_CLI = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const ENTRY = join(ROOT, "src/index.ts");

function runCli(args: string[], env: NodeJS.ProcessEnv, opts: { timeoutMs?: number } = {}): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [TSX_CLI, ENTRY, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 30_000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function runCliAsync(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, ENTRY, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("cli timeout"));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ status: code, stdout, stderr });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** Environment with no inherited ARONA/LLM/BENCHMARK vars so tests are isolated. */
function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(BENCHMARK_|LLM_|OPENAI_|ARONA_)/.test(k)) continue;
    out[k] = v;
  }
  // Ensure Pi in the environment PATH does not leak into doctor outputs; keep node/tsx runnable.
  out.PATH = process.env.PATH ?? "/usr/bin:/bin";
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

const FAKE_TOKEN = "cli-test-token-value-0123456789-abcdef";
const FAKE_KEY = "cli-test-model-key-value-9876543210-zyxwv";
const FAKE_BASE = "http://127.0.0.1:9/api";

function validEnv(stateDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return cleanEnv({
    BENCHMARK_BASE_URL: FAKE_BASE,
    BENCHMARK_TOKEN: FAKE_TOKEN,
    LLM_API_BASE: "http://127.0.0.1:9/llm/v1",
    LLM_API_KEY: FAKE_KEY,
    LLM_MODEL: "mock-model",
    ARONA_STATE_DIR: stateDir,
    ARONA_WORKSPACE_DIR: join(stateDir, "..", "work"),
    ARONA_ALLOW_NONROOT_DEV: "1",
    ...extra,
  });
}

describe("CLI", () => {
  let dir: string;
  let stateDir: string;
  let benchServer: Server | undefined;
  let benchPort = 0;
  let benchRequests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "arona-cli-test-"));
    stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    // Local mock benchmark server (offline, loopback only).
    benchServer = createServer((req, res) => {
      benchRequests.push({ url: req.url ?? "", headers: req.headers });
      if (req.method === "GET" && req.url === "/custom/prefix/challenges") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ unique_code: "u-1", name: "One", flag_count: 2, correct_flag_count: 0 }]));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((r) => benchServer!.listen(0, "127.0.0.1", () => r()));
    const addr = benchServer.address();
    benchPort = typeof addr === "object" && addr ? addr.port : 0;
  });

  afterAll(async () => {
    if (benchServer) await new Promise<void>((r) => benchServer!.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("version prints arona/pi/node versions", () => {
    const r = runCli(["version"], cleanEnv());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("arona 0.1.0");
    expect(r.stdout).toMatch(/^pi \d+\.\d+\.\d+/m);
    expect(r.stdout).toMatch(/^node v\d+\.\d+\.\d+/m);
  });

  it("doctor with missing env exits 1, reports MISSING items and never echoes values", () => {
    const r = runCli(["doctor"], cleanEnv(), { timeoutMs: 40_000 });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/BENCHMARK_BASE_URL\s+MISSING/);
    expect(r.stdout).toMatch(/BENCHMARK_TOKEN\s+MISSING/);
    expect(r.stdout).toMatch(/LLM_API_KEY\s+MISSING/);
    expect(r.stdout).toMatch(/LLM_MODEL\s+MISSING/);
    expect(r.stdout).toContain("Result: FAILED");
    // Isolated env has no ARONA/LLM/OPENAI/BENCHMARK vars, so nothing sensitive can appear.
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    expect(r.stdout).not.toContain(FAKE_KEY);
    expect(r.stderr).not.toContain(FAKE_TOKEN);
  });

  it("doctor with valid fake env exits 0 and never echoes secret values", () => {
    const env = validEnv(stateDir);
    const r = runCli(["doctor"], env, { timeoutMs: 40_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/BENCHMARK_BASE_URL\s+SET/);
    expect(r.stdout).toMatch(/BENCHMARK_TOKEN\s+SET/);
    expect(r.stdout).toMatch(/LLM_API_KEY\s+SET/);
    expect(r.stdout).toMatch(/LLM_MODEL\s+SET/);
    expect(r.stdout).toContain("Result: OK");
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    expect(r.stdout).not.toContain(FAKE_KEY);
    expect(r.stdout).not.toContain(FAKE_BASE);
    expect(r.stderr).not.toContain(FAKE_TOKEN);
    expect(r.stderr).not.toContain(FAKE_KEY);
  });

  it("doctor --json output is valid JSON with statuses only and no secret values", () => {
    const env = validEnv(stateDir);
    const r = runCli(["doctor", "--json"], env, { timeoutMs: 40_000 });
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean;
      env: Array<{ variable: string; status: string }>;
      binaries: Array<{ name: string; present: boolean }>;
      tools: Array<{ name: string; present: boolean }>;
      stateDirWritable: boolean;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.env.find((e) => e.variable === "BENCHMARK_TOKEN")?.status).toBe("SET");
    expect(parsed.stateDirWritable).toBe(true);
    expect(parsed.binaries.some((b) => b.name === "node" && b.present)).toBe(true);
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    expect(r.stdout).not.toContain(FAKE_KEY);
  });

  it("doctor flags INVALID env variables with stable reason codes and no value echo", () => {
    const env = validEnv(stateDir, { BENCHMARK_BASE_URL: "ftp://bad.invalid/secretpath", ARONA_TASK_CONCURRENCY: "9" });
    const r = runCli(["doctor", "--json"], env, { timeoutMs: 40_000 });
    expect(r.status).toBe(1);
    const parsed = JSON.parse(r.stdout) as { ok: boolean; env: Array<{ variable: string; status: string; reasonCode?: string }> };
    expect(parsed.ok).toBe(false);
    const base = parsed.env.find((e) => e.variable === "BENCHMARK_BASE_URL");
    expect(base?.status).toBe("INVALID");
    expect(base?.reasonCode).toBe("UNSUPPORTED_SCHEME");
    expect(r.stdout).not.toContain("bad.invalid");
    expect(r.stdout).not.toContain("secretpath");
  });

  it("doctor --tools prints sanitized version lines for a controlled PATH", () => {
    const fakeBinDir = join(dir, "fakebin");
    mkdirSync(fakeBinDir, { recursive: true });
    const curl = join(fakeBinDir, "curl");
    writeFileSync(curl, "#!/usr/bin/env bash\necho 'curl 8.9.1 (fake-build) SECRET=abc123'\n", { encoding: "utf8" });
    chmodSync(curl, 0o755);
    const jq = join(fakeBinDir, "jq");
    writeFileSync(jq, "#!/usr/bin/env bash\necho 'jq-1.7.1'\n", { encoding: "utf8" });
    chmodSync(jq, 0o755);
    // Provide node's dir so tsx can spawn (spawn uses process.execPath, so PATH only affects probe lookups).
    const env = validEnv(stateDir, { PATH: `${fakeBinDir}:/usr/bin:/bin` });
    const r = runCli(["doctor", "--tools", "--json"], env, { timeoutMs: 60_000 });
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as { toolVersions: Array<{ name: string; present: boolean; version?: string }> };
    const curlRow = parsed.toolVersions.find((t) => t.name === "curl");
    expect(curlRow?.present).toBe(true);
    expect(curlRow?.version).toContain("curl 8.9.1");
    expect(curlRow?.version).not.toContain("abc123");
    expect(curlRow?.version).toContain("[REDACTED]");
    expect(parsed.toolVersions.find((t) => t.name === "jq")?.version).toBe("jq-1.7.1");
    expect(parsed.toolVersions.find((t) => t.name === "ffuf")?.present).toBe(false);
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    expect(r.stdout).not.toContain(FAKE_KEY);
  });

  it("doctor --benchmark performs a read-only list probe and prints prefix + count + fields without token", async () => {
    const env = validEnv(stateDir, {
      BENCHMARK_BASE_URL: `http://127.0.0.1:${benchPort}`,
      ARONA_BENCHMARK_API_PREFIX: "/custom/prefix",
    });
    benchRequests = [];
    const r = await runCliAsync(["doctor", "--benchmark", "--json"], env, 40_000);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as { benchmark: { ok: boolean; prefix: string; challengeCount: number; sampleFields: string[] } };
    expect(parsed.benchmark.ok).toBe(true);
    expect(parsed.benchmark.prefix).toBe("/custom/prefix");
    expect(parsed.benchmark.challengeCount).toBe(1);
    expect(parsed.benchmark.sampleFields).toContain("uniqueCode");
    expect(parsed.benchmark.sampleFields).toContain("flagsTotal");
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    // Token was sent as header, not query
    expect(benchRequests.length).toBeGreaterThanOrEqual(1);
    expect(benchRequests[0]!.url).toBe("/custom/prefix/challenges");
    expect(benchRequests[0]!.headers["benchmark_token"]).toBe(FAKE_TOKEN);
    expect(benchRequests[0]!.url).not.toContain(FAKE_TOKEN);
  });

  it("run without env fails fast with variable names only", () => {
    const r = runCli(["run"], cleanEnv(), { timeoutMs: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/BENCHMARK_BASE_URL MISSING/);
    expect(r.stdout).toBe("");
  });

  it("run with valid env fails cleanly without leaking secrets (agent layer missing or probe fails)", () => {
    // In an isolated sandbox this hits the "agent layer not available" path; in the integrated
    // repo the scheduler starts, prefix probe fails (closed port) and exits 1 with a summary.
    const r = runCli(["run"], validEnv(stateDir, { ARONA_LOG_LEVEL: "silent", BENCHMARK_BASE_URL: "http://127.0.0.1:9/api" }), { timeoutMs: 45_000 });
    expect([0, 1]).toContain(r.status);
    expect(r.stderr).not.toContain(FAKE_TOKEN);
    expect(r.stderr).not.toContain(FAKE_KEY);
    expect(r.stdout).not.toContain(FAKE_TOKEN);
    expect(r.stdout).not.toContain(FAKE_KEY);
    expect(existsSync(join(stateDir, "state.sqlite"))).toBe(true);
    if (!existsSync(join(ROOT, "src/agent/index.ts"))) {
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/agent layer not available/i);
    }
  });

  it("unknown command exits 2 with usage", () => {
    const r = runCli(["bogus-command"], cleanEnv());
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown command 'bogus-command'");
  });

  it("mock-e2e without agent mock module exits 1 with guidance (or runs when agent layer provides it)", () => {
    const hasMock = existsSync(join(ROOT, "src/agent/mock-e2e.ts")) || existsSync(join(ROOT, "src/agent/mock-e2e.js"));
    const r = runCli(["mock-e2e"], cleanEnv({ ARONA_STATE_DIR: join(dir, "mock-state") }), { timeoutMs: 20_000 });
    if (!hasMock) {
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/mock-e2e/);
    } else {
      expect([0, 1]).toContain(r.status);
    }
  });
});

describe("CLI dynamic agent/mock hooks", () => {
  it("main() reports a clean error when agent layer missing for run", async () => {
    const { main } = await import("../../src/index.js");
    const dir = mkdtempSync(join(tmpdir(), "arona-cli-main-"));
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(
        ["run"],
        {
          BENCHMARK_BASE_URL: "http://127.0.0.1:9/api",
          BENCHMARK_TOKEN: FAKE_TOKEN,
          LLM_API_BASE: "http://127.0.0.1:9/llm/v1",
          LLM_API_KEY: FAKE_KEY,
          LLM_MODEL: "mock",
          ARONA_STATE_DIR: dir,
          ARONA_WORKSPACE_DIR: join(dir, "..", "work"),
          ARONA_ALLOW_NONROOT_DEV: "1",
          ARONA_LOG_LEVEL: "silent",
        },
        { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
      );
      expect([0, 1]).toContain(code);
      expect(err.join("")).not.toContain(FAKE_TOKEN);
      expect(err.join("")).not.toContain(FAKE_KEY);
      if (!existsSync(join(ROOT, "src/agent/index.ts"))) {
        expect(code).toBe(1);
        expect(err.join("")).toMatch(/agent layer not available/i);
        expect(out.join("")).toBe("");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("main() mock-e2e falls back cleanly when agent module absent", async () => {
    const { main } = await import("../../src/index.js");
    const err: string[] = [];
    const hasMock = existsSync(join(ROOT, "src/agent/mock-e2e.ts")) || existsSync(join(ROOT, "src/agent/mock-e2e.js"));
    const code = await main(["mock-e2e"], {}, { stdout: () => {}, stderr: (t) => err.push(t) });
    if (!hasMock) {
      expect(code).toBe(1);
      expect(err.join("")).toMatch(/mock-e2e/);
    } else {
      expect([0, 1]).toContain(code);
    }
  });
});


describe("CLI solve", () => {
  it("solve without unique_code exits 2 with usage", () => {
    const r = runCli(["solve"], cleanEnv());
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unique_code required");
  });

  it("solve without env fails fast with variable names only", () => {
    const r = runCli(["solve", "CHAL-001"], cleanEnv(), { timeoutMs: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/config error: (BENCHMARK_|LLM_)/);
    expect(r.stderr).not.toContain(FAKE_TOKEN);
    expect(r.stderr).not.toContain(FAKE_KEY);
  });
});

describe("solve flag parsing helpers", () => {
  it("parseNonNegativeInt keeps 0 and rejects malformed/negative values", async () => {
    const { parseNonNegativeInt } = await import("../../src/index.js");
    expect(parseNonNegativeInt("0", 5)).toBe(0);
    expect(parseNonNegativeInt("12", 5)).toBe(12);
    expect(parseNonNegativeInt("-3", 5)).toBe(5);
    expect(parseNonNegativeInt("abc", 5)).toBe(5);
    expect(parseNonNegativeInt("", 5)).toBe(5);
    expect(parseNonNegativeInt(" 7 ", 5)).toBe(7);
  });
});
