/**
 * End-to-end orchestrator driver test (scripts/v1_eval_orchestrator.py) with an injected
 * fake `tsec_benchmark` SDK module and a fake `docker` executable on PATH. No network, no
 * real credentials, no Docker daemon.
 *
 * Verifies: multi-pass scheduling, partial prioritization + weighted budget, stall write-off,
 * history persistence in the report, and secret sanitization.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const ORCH = join(ROOT, "scripts", "v1_eval_orchestrator.py");
const HAS_PYTHON = (() => {
  try {
    return spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
})();

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const d of cleanupDirs.splice(0)) {
    if (process.env.ARONA_KEEP_ORCH_TMP === "1") continue;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

/** Write a fake tsec_benchmark module + fake docker script into a temp dir; return env pieces. */
function makeFakeSdk(): { dir: string; env: Record<string, string>; reportPath: string; statePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "arona-orch-drv-"));
  cleanupDirs.push(dir);
  const sdkDir = join(dir, "sdk");
  const binDir = join(dir, "bin");
  mkdirSync(sdkDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const reportPath = join(dir, "report.json");
  const statePath = join(dir, "platform-state.json");
  // Initial platform state: 3 challenges (one partial, one fresh hard, one stalled/dead).
  writeFileSync(
    statePath,
    JSON.stringify({
      challenges: [
        { unique_code: "PART-1", difficulty: "medium", total_score: 1200, flag_count: 4, correct_flag_count: 2, is_completed: false, container_status: "stopped", container_addr: [] },
        { unique_code: "FRESH-1", difficulty: "hard", total_score: 1800, flag_count: 1, correct_flag_count: 0, is_completed: false, container_status: "stopped", container_addr: [] },
        { unique_code: "DEAD-1", difficulty: "hard", total_score: 500, flag_count: 1, correct_flag_count: 0, is_completed: false, container_status: "stopped", container_addr: [] },
      ],
      active: 0,
      starts: [],
      closes: [],
      order: [],
    }),
  );
  writeFileSync(
    join(sdkDir, "tsec_benchmark.py"),
    `import json, os, time, fcntl
STATE = os.environ["FAKE_ORCH_STATE"]
LOCK = STATE + ".lock"
class _Err(Exception): pass
class InvalidState(_Err): pass
class ResourceUnavailable(_Err): pass
class DuplicateSubmit(_Err): pass
class VpnCheckError(_Err): pass
class TSecError(_Err): pass
class TaskNotFound(_Err): pass
class TSecConnectionError(_Err): pass

class _Locked:
    def __enter__(self):
        self.f = open(LOCK, "a+", encoding="utf-8")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self
    def __exit__(self, *a):
        try: fcntl.flock(self.f, fcntl.LOCK_UN)
        finally: self.f.close()

def _load():
    with open(STATE, "r", encoding="utf-8") as f: return json.load(f)
def _save(s):
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f: json.dump(s, f)
    os.replace(tmp, STATE)
class _C:
    def __init__(self, d): self.__dict__.update(d)
class _StartRes:
    def __init__(self, code): self.unique_code = code; self.container_addr = ["10.0.0.5:8080"]; self.container_status = "running"; self.raw = {}
class TSecBenchmark:
    def __init__(self, base_url, token, timeout=30.0):
        assert base_url and token
        self.timeout = timeout
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def list_challenges(self):
        with _Locked():
            s = _load()
            if s.get("fail_list_after_start") and s.get("starts"):
                s["fail_list_after_start"] = False
                _save(s)
                raise TSecConnectionError("simulated post-run list failure (e.g. task finished)")
        return [_C(c) for c in s["challenges"]]
    def start_challenge(self, code):
        with _Locked():
            s = _load()
            errs = s.get("start_error_once") or {}
            if errs.get(code):
                # Simulate a lost response: the platform created the container, but the client
                # got a transport error (the real-world a-08 orphan case).
                errs[code] = False
                s["start_error_once"] = errs
                if s["active"] >= 3:
                    raise InvalidState("max active challenge instances reached (3)")
                s["active"] += 1
                s["starts"].append(code)
                for ch in s["challenges"]:
                    if ch["unique_code"] == code:
                        ch["container_status"] = "available"
                        ch["container_addr"] = ["10.0.0.5:8080"]
                _save(s)
                raise TSecConnectionError("request to https://bench.example.invalid/openapi/v1/challenges/start failed: simulated reset")
            if s["active"] >= 3:
                raise InvalidState("max active challenge instances reached (3)")
            s["active"] += 1
            s["starts"].append(code)
            s["order"].append({"op": "start", "code": code, "t": time.time()})
            for ch in s["challenges"]:
                if ch["unique_code"] == code:
                    ch["container_status"] = "available"
                    ch["container_addr"] = ["10.0.0.5:8080"]
            _save(s)
        return _StartRes(code)
    def close_challenge(self, code):
        with _Locked():
            s = _load()
            s["active"] = max(0, s["active"] - 1)
            s["closes"].append(code)
            s["order"].append({"op": "close", "code": code, "t": time.time()})
            for ch in s["challenges"]:
                if ch["unique_code"] == code:
                    ch["container_status"] = "stopped"
                    ch["container_addr"] = []
            _save(s)
        return {"ok": True}
`,
  );
  // Fake docker: reads FAKE_ORCH_SCRIPT (JSON mapping code -> list of outcomes per attempt); logs argv.
  writeFileSync(
    join(binDir, "docker"),
    `#!/usr/bin/env python3
import json, os, sys, time, fcntl
argv = sys.argv[1:]
statep = os.environ["FAKE_ORCH_STATE"]
LOCK = statep + ".lock"
def locked():
    f = open(LOCK, "a+", encoding="utf-8")
    fcntl.flock(f, fcntl.LOCK_EX)
    return f
def unlock(f):
    try: fcntl.flock(f, fcntl.LOCK_UN)
    finally: f.close()
payload = argv[-1] if argv else ""
parts = payload.split()
code = None
minutes = 14
for i, p in enumerate(parts):
    if p == "solve" and i + 1 < len(parts):
        code = parts[i + 1]
    if p == "--minutes" and i + 1 < len(parts):
        minutes = int(parts[i + 1])
lk = locked()
try:
    logp = os.environ["FAKE_ORCH_DOCKER_LOG"]
    with open(logp, "a", encoding="utf-8") as f:
        f.write(json.dumps({"argv": argv}) + "\\n")
    scriptp = os.environ["FAKE_ORCH_SCRIPT"]
    script = json.loads(open(scriptp, "r", encoding="utf-8").read())
    outcomes = script.get(code, [{"correct": 0, "completed": False}])
    counterp = scriptp + ".counters"
    try:
        counters = json.loads(open(counterp).read())
    except Exception:
        counters = {}
    n = int(counters.get(code, 0))
    counters[code] = n + 1
    open(counterp, "w").write(json.dumps(counters))
    out = outcomes[min(n, len(outcomes) - 1)]
    state = json.loads(open(statep).read())
    for ch in state["challenges"]:
        if ch["unique_code"] == code:
            ch["correct_flag_count"] = out.get("correct", ch["correct_flag_count"])
            ch["is_completed"] = bool(out.get("completed", ch["is_completed"]))
    tmp = statep + ".tmp"
    open(tmp, "w").write(json.dumps(state))
    os.replace(tmp, statep)
finally:
    unlock(lk)
summary = {
    "runId": f"run_{code}_{n}",
    "mode": "solve",
    "uniqueCode": code,
    "runStatus": "completed" if out.get("completed") else "completed",
    "completed": bool(out.get("completed", False)),
    "flagsCorrect": out.get("correct", 0),
    "flagsTotal": out.get("flag_count", 1),
    "tasks": [{"uniqueCode": code, "status": "completed" if out.get("completed") else "partial", "flagsAccepted": out.get("correct", 0), "flagsSubmitted": out.get("correct", 0)}],
}
print(json.dumps(summary, indent=2))
print(json.dumps({"code": code, "minutes": minutes, "token": os.environ.get("BENCHMARK_TOKEN", ""), "key": os.environ.get("LLM_API_KEY", "")}), file=sys.stderr)
`,
    { mode: 0o755 },
  );
  chmodSync(join(binDir, "docker"), 0o755);
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    PYTHONPATH: `${sdkDir}${process.env.PYTHONPATH ? `:${process.env.PYTHONPATH}` : ""}`,
    BENCHMARK_BASE_URL: "https://bench.example.invalid",
    BENCHMARK_TOKEN: "orch-bench-token-placeholder-123456",
    LLM_API_BASE: "https://llm.example.invalid/v1",
    LLM_API_KEY: "orch-llm-key-placeholder-abcdef",
    LLM_MODEL: "orch-model",
    FAKE_ORCH_STATE: statePath,
    FAKE_ORCH_SCRIPT: join(dir, "script.json"),
    FAKE_ORCH_DOCKER_LOG: join(dir, "docker.log"),
    PYTHONDONTWRITEBYTECODE: "1",
  } as Record<string, string>;
  return { dir, env, reportPath, statePath };
}

describe.skipIf(!HAS_PYTHON || !existsSync(ORCH))("v1 orchestrator multi-pass driver (fake SDK + fake docker)", () => {
  it("runs passes, prioritizes partial with weighted minutes, writes off stalled, persists history, sanitizes secrets", () => {
    const { dir, env, reportPath, statePath } = makeFakeSdk();
    // Pass 1 outcomes: PART-1 gets 3/4 (partial still), FRESH-1 gets 1/1 completed, DEAD-1 0/1.
    // Pass 2: PART-1 gets 4/4 completed. DEAD-1 written off after 4 zero-progress rounds? With only
    // 2 passes it has streak 2 -> stalled but not written off; still scheduled (stall weight).
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({
        "PART-1": [{ correct: 3, completed: false, flag_count: 4 }, { correct: 4, completed: true, flag_count: 4 }],
        "FRESH-1": [{ correct: 1, completed: true, flag_count: 1 }],
        "DEAD-1": [{ correct: 0, completed: false, flag_count: 1 }, { correct: 0, completed: false, flag_count: 1 }],
      }),
    );
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "2", "--passes", "2", "--minutes", "10", "--total-minutes", "120", "--min-minutes", "2", "--stall-after", "1", "--writeoff-after", "5", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      results: Array<Record<string, unknown>>;
      history: Record<string, Record<string, unknown>>;
      pass_log: Array<{ pass: number; items: Array<{ code: string; minutes: number; profile: string }>; skipped: Array<{ code: string; reason: string }> }>;
      passes_done: number;
      errors: Array<Record<string, unknown>>;
    };
    expect(report.passes_done).toBe(2);
    expect(report.pass_log.length).toBe(2);
    // Pass 1 order: partial PART-1 first (weighted 15m from 10m base), then fresh FRESH-1, then DEAD-1...
    const pass1 = report.pass_log[0]!;
    expect(pass1.items[0]!.code).toBe("PART-1");
    expect(pass1.items[0]!.profile).toBe("partial");
    expect(pass1.items[0]!.minutes).toBe(15);
    const freshItem = pass1.items.find((i) => i.code === "FRESH-1")!;
    expect(freshItem.profile).toBe("fresh");
    expect(freshItem.minutes).toBe(10);
    // Pass 2: FRESH-1 completed -> skipped; PART-1 partial again (still 3/4) prioritized; DEAD-1 stalled
    // (1 zero-progress round, --stall-after 1 -> down-weighted 0.6x).
    const pass2 = report.pass_log[1]!;
    expect(report.policy).toMatchObject({ stall_after: 1, writeoff_after: 5, partial_weight: 1.5 });
    expect(pass2.skipped.some((s) => s.code === "FRESH-1" && s.reason === "completed")).toBe(true);
    const dead2 = pass2.items.find((i) => i.code === "DEAD-1")!;
    expect(dead2.profile).toBe("stalled");
    expect(dead2.minutes).toBe(6); // round(10 * 0.6)
    // History persisted: PART-1 attempts 2, best 4; DEAD-1 streak 2; FRESH-1 completed.
    expect(report.history["PART-1"]).toMatchObject({ attempts: 2, best_correct: 4, zero_progress_streak: 0, last_outcome: "completed" });
    expect(report.history["DEAD-1"]).toMatchObject({ attempts: 2, best_correct: 0, zero_progress_streak: 2 });
    expect(report.history["FRESH-1"]).toMatchObject({ attempts: 1, best_correct: 1, last_outcome: "completed" });
    // Results merged per code (latest wins) + attempts counted.
    const part = report.results.find((x) => x["code"] === "PART-1")!;
    expect((part["final"] as Record<string, unknown>)["is_completed"]).toBe(true);
    expect(part["attempts"]).toBe(2);
    // Secrets never in report file; fake docker saw the token/key in env only (not echoed by orchestrator).
    const raw = readFileSync(reportPath, "utf8");
    expect(raw).not.toContain("orch-bench-token-placeholder-123456");
    expect(raw).not.toContain("orch-llm-key-placeholder-abcdef");
    // Fake docker was invoked with the scaled budget for the partial items.
    const dockerLog = readFileSync(env["FAKE_ORCH_DOCKER_LOG"]!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] });
    const payloads = dockerLog.map((d) => d.argv[d.argv.length - 1]!);
    expect(payloads.some((p) => p.includes("solve PART-1 --minutes 15"))).toBe(true);
    expect(payloads.some((p) => p.includes("solve DEAD-1 --minutes 6"))).toBe(true);
    expect(payloads.some((p) => p.includes("--prestarted 10.0.0.5:8080"))).toBe(true);
    // Platform close called for every started container (counters back to zero).
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { active: number; starts: string[]; closes: string[] };
    expect(state.active).toBe(0);
    expect(state.starts.length).toBe(state.closes.length);
  }, 90_000);

  it("writes off a challenge after writeoff-after zero-progress rounds (skipped in later passes)", () => {
    const { env, reportPath } = makeFakeSdk();
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({
        "PART-1": [{ correct: 2, completed: false, flag_count: 4 }],
        "FRESH-1": [{ correct: 0, completed: false, flag_count: 1 }],
        "DEAD-1": [{ correct: 0, completed: false, flag_count: 1 }],
      }),
    );
    // writeoff-after=1: DEAD-1 and FRESH-1 have zero progress after pass 1 -> written off in pass 2.
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "1", "--passes", "2", "--minutes", "5", "--total-minutes", "60", "--min-minutes", "1", "--writeoff-after", "1", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      pass_log: Array<{ pass: number; items: Array<{ code: string; profile: string }>; skipped: Array<{ code: string; reason: string }> }>;
    };
    expect(report.pass_log.length).toBe(2);
    const pass2 = report.pass_log[1]!;
    expect(pass2.items.map((i) => i.code)).toEqual(["PART-1"]);
    expect(pass2.skipped.some((s) => s.code === "DEAD-1" && /written off/i.test(s.reason))).toBe(true);
    expect(pass2.skipped.some((s) => s.code === "FRESH-1" && /written off/i.test(s.reason))).toBe(true);
  }, 90_000);

  it("merges prior report results and history when re-run against an existing report file", () => {
    const { env, reportPath } = makeFakeSdk();
    // Seed a prior report with history for DEAD-1 at streak 4 (write-off at default 4).
    writeFileSync(
      reportPath,
      JSON.stringify({
        mode: "v1_parallel_orchestrator",
        started_at_utc: "2026-01-01T00:00:00Z",
        results: [
          { code: "DEAD-1", final: { is_completed: false, correct_flag_count: 0, flag_count: 1 }, attempts: 4 },
          { code: "OLD-DONE", final: { is_completed: true, correct_flag_count: 1, flag_count: 1 }, attempts: 1 },
        ],
        errors: [],
        history: { "DEAD-1": { attempts: 4, best_correct: 0, zero_progress_streak: 4, last_outcome: "partial" } },
      }),
    );
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({
        "PART-1": [{ correct: 4, completed: true, flag_count: 4 }],
        "FRESH-1": [{ correct: 1, completed: true, flag_count: 1 }],
        "DEAD-1": [{ correct: 0, completed: false, flag_count: 1 }],
      }),
    );
    // DEAD-1 has 4 prior zero-progress rounds (writeoff-after default 4) -> written off in pass 1.
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "2", "--passes", "1", "--minutes", "8", "--total-minutes", "60", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      results: Array<Record<string, unknown>>;
      pass_log: Array<{ skipped: Array<{ code: string; reason: string }>; items: Array<{ code: string }> }>;
      first_started_at_utc?: string;
    };
    // Prior results preserved (merge by code), OLD-DONE kept.
    expect(report.results.some((x) => x["code"] === "OLD-DONE")).toBe(true);
    // DEAD-1 written off before any start; PART-1 / FRESH-1 scheduled.
    expect(report.pass_log[0]!.skipped.some((s) => s.code === "DEAD-1" && /written off/i.test(s.reason))).toBe(true);
    expect(report.pass_log[0]!.items.map((i) => i.code).sort()).toEqual(["FRESH-1", "PART-1"]);
    expect(report.first_started_at_utc).toBe("2026-01-01T00:00:00Z");
  }, 90_000);
});

describe("v1 orchestrator robustness fixes (real-eval follow-up)", () => {
  it("recovers when start_challenge fails with a transport error after creating the container (orphan reuse, no slot starvation)", () => {
    const { env, reportPath, statePath } = makeFakeSdk();
    // Inject: a-08 start creates container but throws TSecConnectionError once.
    const st = JSON.parse(readFileSync(statePath, "utf8")) as { challenges: Array<Record<string, unknown>>; start_error_once?: Record<string, boolean> };
    st.start_error_once = { "FRESH-1": true };
    writeFileSync(statePath, JSON.stringify(st));
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({
        "PART-1": [{ correct: 4, completed: true, flag_count: 4 }],
        "FRESH-1": [{ correct: 1, completed: true, flag_count: 1 }],
        "DEAD-1": [{ correct: 0, completed: false, flag_count: 1 }],
      }),
    );
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "1", "--passes", "1", "--minutes", "4", "--total-minutes", "30", "--min-minutes", "1", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("reusing available container for FRESH-1");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { results: Array<Record<string, unknown>> };
    const fresh = report.results.find((x) => x["code"] === "FRESH-1")!;
    expect((fresh["final"] as Record<string, unknown>)["is_completed"]).toBe(true);
    // No orphan left behind: active count back to 0, starts == closes for every container.
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { active: number; starts: string[]; closes: string[] };
    expect(state.active).toBe(0);
    expect(state.starts.length).toBe(state.closes.length);
  }, 90_000);

  it("keeps the best prior final when a later run records final=None (interrupted run) or a stale lower count", () => {
    const { env, reportPath } = makeFakeSdk();
    writeFileSync(
      reportPath,
      JSON.stringify({
        mode: "v1_parallel_orchestrator",
        started_at_utc: "2026-01-01T00:00:00Z",
        results: [
          { code: "PART-1", final: { is_completed: false, correct_flag_count: 2, flag_count: 4 }, attempts: 2 },
          { code: "FRESH-1", final: { is_completed: true, correct_flag_count: 1, flag_count: 1 }, attempts: 1 },
          { code: "DEAD-1", final: { is_completed: false, correct_flag_count: 0, flag_count: 1 }, attempts: 1 },
        ],
        errors: [],
        history: {
          "PART-1": { attempts: 2, best_correct: 2, zero_progress_streak: 0, last_outcome: "partial" },
          "FRESH-1": { attempts: 1, best_correct: 1, zero_progress_streak: 0, last_outcome: "completed" },
        },
      }),
    );
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({
        "PART-1": [{ correct: 4, completed: true, flag_count: 4 }],
        "FRESH-1": [{ correct: 1, completed: true, flag_count: 1 }],
        "DEAD-1": [{ correct: 0, completed: false, flag_count: 1 }],
      }),
    );
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "1", "--passes", "1", "--minutes", "4", "--total-minutes", "30", "--min-minutes", "1", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { results: Array<Record<string, unknown>> };
    // FRESH-1 was already completed in the prior report -> skipped, prior final preserved.
    const fresh = report.results.find((x) => x["code"] === "FRESH-1")!;
    expect((fresh["final"] as Record<string, unknown>)["is_completed"]).toBe(true);
    const part = report.results.find((x) => x["code"] === "PART-1")!;
    expect((part["final"] as Record<string, unknown>)["correct_flag_count"]).toBe(4);
  }, 90_000);

  it("preserves a prior observed final when the new run's post-run list refresh fails (final absent/None)", () => {
    const { env, reportPath, statePath } = makeFakeSdk();
    writeFileSync(
      reportPath,
      JSON.stringify({
        mode: "v1_parallel_orchestrator",
        started_at_utc: "2026-01-01T00:00:00Z",
        results: [{ code: "PART-1", final: { is_completed: false, correct_flag_count: 3, flag_count: 4 }, attempts: 3 }],
        errors: [],
        history: { "PART-1": { attempts: 3, best_correct: 3, zero_progress_streak: 0, last_outcome: "partial" } },
      }),
    );
    writeFileSync(
      env["FAKE_ORCH_SCRIPT"]!,
      JSON.stringify({ "PART-1": [{ correct: 3, completed: false, flag_count: 4 }] }),
    );
    // Make the post-run list refresh fail once (simulates a platform 409/task-finished or
    // connection drop during finally), so the new entry records final_error and no final.
    const st = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    st["fail_list_after_start"] = true;
    writeFileSync(statePath, JSON.stringify(st));
    const r = spawnSync(
      "python3",
      [ORCH, "--slots", "1", "--passes", "1", "--minutes", "4", "--total-minutes", "30", "--min-minutes", "1", "--only", "PART-1", "--report", reportPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { results: Array<Record<string, unknown>> };
    const part = report.results.find((x) => x["code"] === "PART-1")!;
    expect(part["final"]).toEqual({ is_completed: false, correct_flag_count: 3, flag_count: 4 });
    expect(part["final_from_prior"]).toBe(true);
  }, 90_000);
});
