import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createExecRunner, redactExecResult, MAX_STDOUT_JSON_BYTES } from "../../src/tools/exec.js";
import { Logger } from "../../src/logger.js";
import { Redactor } from "../../src/state/redact.js";
import type { ExecRequest, ExecResult } from "../../src/types.js";
import { makeEnv } from "./_helpers.js";

/**
 * Fake arona-exec binary: a Node script that speaks the stdin/stdout JSON protocol.
 * Behaviour is selected via ARGV/env-free request fields (argv[1]):
 *   echo       -> returns ok:true with stdout from argv[1] (or stdin echo)
 *   sleep      -> sleeps for `timeoutMs + 10000` (triggers the wall timeout)
 *   slowgrace  -> sleeps forever (wall timeout with tiny wallGraceMs in tests)
 *   badjson    -> prints non-JSON
 *   badschema  -> wrong schemaVersion
 *   badreqid   -> wrong requestId
 *   nonok      -> ok:false exitCode 2
 *   flood      -> prints huge stdout (exec guard)
 *   ignoreterm -> never exits on SIGTERM (wall kill)
 */
function writeFakeBinary(dir: string): string {
  const path = join(dir, "fake-arona-exec.mjs");
  const script = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const mode = process.argv[2] ?? "echo";
const stdin = readFileSync(0, "utf8");
let req;
try { req = JSON.parse(stdin); } catch { process.stderr.write("bad stdin json\\n"); process.exit(3); }
const base = {
  schemaVersion: 1,
  requestId: req.requestId,
  ok: true,
  exitCode: 0,
  signal: null,
  timedOut: false,
  durationMs: 1,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutBytes: 0,
  stderrBytes: 0,
};
const out = (obj) => { process.stdout.write(JSON.stringify(obj)); process.exit(0); };
if (mode === "echo") {
  const cmd = req.argv?.[req.argv.length - 1] ?? "";
  const text = "echo:" + cmd + "|cwd=" + req.cwd + "|env=" + Object.keys(req.env).sort().join(",");
  out({ ...base, stdout: text, stdoutBytes: Buffer.byteLength(text), stderr: "diag line\\n", stderrBytes: 10 });
} else if (mode === "badjson") {
  process.stdout.write("not-json{{{");
  process.exit(0);
} else if (mode === "badschema") {
  out({ ...base, schemaVersion: 2 });
} else if (mode === "badreqid") {
  out({ ...base, requestId: "someone-else" });
} else if (mode === "nonok") {
  out({ ...base, ok: false, exitCode: 2, stderr: "failed\\n", stderrBytes: 7 });
} else if (mode === "timeout") {
  // Simulate the binary reporting its own timeout.
  out({ ...base, ok: false, exitCode: null, timedOut: true, signal: "SIGKILL", stdout: "partial" });
} else if (mode === "sleep") {
  setTimeout(() => out({ ...base, stdout: "too late" }), 60_000);
} else if (mode === "badargs") {
  process.stderr.write("missing --json\\n");
  process.exit(64);
} else if (mode === "flood") {
  const chunk = "x".repeat(1024 * 1024);
  for (let i = 0; i < 12; i++) process.stdout.write(chunk);
  process.exit(0);
} else if (mode === "partial") {
  process.stdout.write(JSON.stringify(base) + "   \\n\\n");
  process.exit(0);
} else {
  out(base);
}
`;
  writeFileSync(path, script, { encoding: "utf8" });
  chmodSync(path, 0o755);
  return path;
}

function baseReq(overrides: Partial<Omit<ExecRequest, "schemaVersion">> = {}): Omit<ExecRequest, "schemaVersion"> {
  return {
    requestId: "tc-1",
    challengeId: "ch-1",
    uid: 1000,
    gid: 1000,
    cwd: "/tmp",
    workspaceRoot: "/tmp",
    argv: ["/bin/bash", "-lc", "echo hi"],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    maxFileBytes: 1024 * 1024,
    ...overrides,
  };
}

describe("exec-runner", () => {
  let dir: string;
  let fakeBin: string;
  let env: ReturnType<typeof makeEnv>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "arona-exec-test-"));
    fakeBin = writeFakeBinary(dir);
    env = makeEnv();
  });

  afterAll(() => {
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it("roundtrips stdin JSON and returns parsed result", async () => {
    // Fake binary reads argv[2] as mode; spawn passes ["--json"] only, so dispatch on argv content is
    // done through the request's argv[2]. Use a tiny wrapper binary per mode instead.
    const modeBin = join(dir, "mode-echo.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" echo\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const logger = new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} });
    const runner = createExecRunner({ binaryPath: modeBin, config: env.config, logger, allowNonRootDev: true });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.schemaVersion).toBe(1);
    expect(res.requestId).toBe("tc-1");
    expect(res.stdout).toContain("echo:echo hi|cwd=/tmp|env=PATH");
    expect(res.stderr).toContain("diag line");
  });

  it("passes through ok:false results from the binary", async () => {
    const modeBin = join(dir, "mode-nonok.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" nonok\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const logger = new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} });
    const runner = createExecRunner({ binaryPath: modeBin, config: env.config, logger, allowNonRootDev: true });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.errorCode).toBeUndefined();
    expect(res.stderr).toContain("failed");
  });

  it("tolerates trailing whitespace on stdout JSON", async () => {
    const modeBin = join(dir, "mode-partial.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" partial\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(true);
    expect(res.requestId).toBe("tc-1");
  });

  it("returns BAD_OUTPUT for non-JSON stdout", async () => {
    const modeBin = join(dir, "mode-badjson.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" badjson\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("BAD_OUTPUT");
  });

  it("rejects schemaVersion mismatch and requestId mismatch", async () => {
    for (const mode of ["badschema", "badreqid"]) {
      const modeBin = join(dir, `mode-${mode}.sh`);
      writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" ${mode}\n`, { encoding: "utf8" });
      chmodSync(modeBin, 0o755);
      const runner = createExecRunner({
        binaryPath: modeBin,
        config: env.config,
        logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
        allowNonRootDev: true,
      });
      const res = await runner.execute(baseReq());
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("BAD_OUTPUT");
    }
  });

  it("returns EXEC_NOT_FOUND (structured, never throws) when binary is missing", async () => {
    const runner = createExecRunner({
      binaryPath: join(dir, "does-not-exist-binary"),
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("EXEC_NOT_FOUND");
    expect(res.requestId).toBe("tc-1");
  });

  it("kills the binary on wall timeout and returns EXEC_TIMEOUT", async () => {
    const modeBin = join(dir, "mode-sleep.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" sleep\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
      wallGraceMs: 50,
    });
    const started = Date.now();
    const res = await runner.execute(baseReq({ timeoutMs: 100, graceMs: 10 }));
    const elapsed = Date.now() - started;
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("EXEC_TIMEOUT");
    expect(res.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(5000);
  });

  it("kills the binary on AbortSignal and returns ABORTED", async () => {
    const modeBin = join(dir, "mode-sleep-abort.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" sleep\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const res = await runner.execute(baseReq({ timeoutMs: 30_000 }), { signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("ABORTED");
  });

  it("rejects spawning when non-root and uid differs without allowNonRootDev", async () => {
    const fakeRoot = makeEnv({ ARONA_ALLOW_NONROOT_DEV: "" });
    try {
      const runner = createExecRunner({
        binaryPath: fakeBin,
        config: fakeRoot.config,
        logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
        allowNonRootDev: false,
      });
      const euid = typeof process.geteuid === "function" ? process.geteuid() : -1;
      if (euid !== 0 && euid !== -1) {
        const res = await runner.execute(baseReq({ uid: euid + 1 }));
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("PRIVILEGE_REQUIRED");
        // Same euid is allowed (no privilege drop needed).
        const same = await runner.execute(baseReq({ uid: euid }));
        expect(same.errorCode).not.toBe("PRIVILEGE_REQUIRED");
      }
    } finally {
      fakeRoot.cleanup();
    }
  });

  it("redacts secrets in stdout/stderr through the logger redactor", async () => {
    const redactor = new Redactor();
    const secret = "super-secret-token-value-123456";
    redactor.registerSecret(secret);
    const modeBin = join(dir, "mode-echo-redact.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" echo\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor, sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq({ argv: ["/bin/bash", "-lc", `echo ${secret}`] }));
    expect(res.ok).toBe(true);
    expect(res.stdout).not.toContain(secret);
    expect(res.stdout).toContain("[REDACTED]");

    // redactExecResult directly
    const raw: ExecResult = { ...res, stdout: `leak ${secret}`, stderr: `err ${secret}`, error: `Authorization: Bearer ${secret}` };
    const red = redactExecResult(raw, redactor);
    expect(red.stdout).not.toContain(secret);
    expect(red.stderr).not.toContain(secret);
    expect(red.error).not.toContain(secret);
  });

  it("guards against runaway stdout JSON", async () => {
    const modeBin = join(dir, "mode-flood.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" flood\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
      maxStdoutJsonBytes: 64 * 1024,
    });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("EXEC_OUTPUT_TOO_LARGE");
    expect(MAX_STDOUT_JSON_BYTES).toBe(8 * 1024 * 1024);
  });

  it("returns BAD_OUTPUT when the binary exits without JSON (e.g. usage error)", async () => {
    const modeBin = join(dir, "mode-badargs.sh");
    writeFileSync(modeBin, `#!/usr/bin/env bash\nexec "${fakeBin}" badargs\n`, { encoding: "utf8" });
    chmodSync(modeBin, 0o755);
    const runner = createExecRunner({
      binaryPath: modeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq());
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("BAD_OUTPUT");
    expect(readFileSync(modeBin, "utf8").length).toBeGreaterThan(0);
  });
});

describe("exec-runner with fake-arona-exec (worker-B script)", () => {
  const candidate = resolve(__dirname, "../../../worker-B/tests/scripts/fake-arona-exec.mjs");
  const fakeBin = existsSync(candidate) ? candidate : undefined;
  const env = makeEnv();
  afterAll(() => env.cleanup());

  it("executes a real command through the fake binary and returns truncated result", async () => {
    if (!fakeBin) return; // peer script absent in isolated sandbox
    const runner = createExecRunner({
      binaryPath: fakeBin,
      config: env.config,
      logger: new Logger({ level: "silent", redactor: new Redactor(), sink: () => {} }),
      allowNonRootDev: true,
    });
    const res = await runner.execute(baseReq({ uid: typeof process.geteuid === "function" ? process.geteuid() : 1000, argv: ["/bin/bash", "-lc", "echo hello-fake-exec"] }));
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("hello-fake-exec");
    expect(res.schemaVersion).toBe(1);
    expect(res.requestId).toBe("tc-1");
    // Nonzero exit
    const bad = await runner.execute(baseReq({ argv: ["/bin/bash", "-lc", "exit 3"] }));
    expect(bad.ok).toBe(false);
    expect(bad.exitCode).toBe(3);
    // Timeout
    const toRes = await runner.execute(baseReq({ timeoutMs: 200, argv: ["/bin/bash", "-lc", "sleep 5"] }));
    expect(toRes.ok).toBe(false);
    expect(toRes.timedOut).toBe(true);
    // Missing command
    const nf = await runner.execute(baseReq({ argv: ["/nonexistent/command-arona-test"] }));
    expect(nf.ok).toBe(false);
    expect(nf.errorCode).toBe("EXEC_NOT_FOUND");
  });
});
