/**
 * M3 orchestrator scheduling policy tests (scripts/v1_orch_schedule.py, pure stdlib).
 * Exercises the real Python module through `python3 -I -c` with JSON on stdin/stdout.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const MODULE = join(ROOT, "scripts", "v1_orch_schedule.py");
const HAS_PYTHON = (() => {
  try {
    return spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
})();

interface PlanItemOut {
  code: string;
  minutes: number;
  weight: number;
  profile: string;
  reason: string;
  remaining: number | null;
  accepted: number;
}
interface PlanOut {
  items: PlanItemOut[];
  skipped: Array<{ code: string; reason: string }>;
}

function runPy(code: string, input: unknown): unknown {
  const body = `${code}\n`;
  const r = spawnSync("python3", ["-I", "-B", "-c", body], {
    cwd: ROOT,
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.status !== 0) throw new Error(`python failed (status=${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout || "null");
}

const PRELUDE = `import sys, json
sys.path.insert(0, ${JSON.stringify(join(ROOT, "scripts"))})
import v1_orch_schedule as s
payload = json.loads(sys.stdin.read())
`;

describe.skipIf(!HAS_PYTHON || !existsSync(MODULE))("v1 orchestrator scheduling policy (python)", () => {
  it("prioritizes partial challenges by remaining flags and grants weighted budget with slack", () => {
    const out = runPy(
      `${PRELUDE}
cands = [s.Candidate(**c) for c in payload["candidates"]]
pol = s.Policy(**payload["policy"])
plan = s.plan_pass(cands, payload["history"], minutes=payload["minutes"], remaining_minutes=payload["remaining_minutes"], policy=pol)
print(json.dumps({"items": [{"code": i.code, "minutes": i.minutes, "weight": i.weight, "profile": i.profile, "reason": i.reason, "remaining": i.remaining, "accepted": i.accepted} for i in plan.items], "skipped": plan.skipped}))`,
      {
        candidates: [
          { code: "fresh_hard", difficulty: "hard", score: 1800, flag_count: 6, correct: 0, is_completed: false },
          { code: "partial_far", difficulty: "medium", score: 1200, flag_count: 4, correct: 1, is_completed: false },
          { code: "partial_near", difficulty: "medium", score: 1200, flag_count: 4, correct: 3, is_completed: false },
          { code: "done", difficulty: "easy", score: 100, flag_count: 1, correct: 1, is_completed: true },
          { code: "stalled_x2", difficulty: "hard", score: 500, flag_count: 1, correct: 0, is_completed: false },
        ],
        history: {
          stalled_x2: { attempts: 2, best_correct: 0, zero_progress_streak: 2, last_outcome: "failed" },
        },
        policy: { partial_weight: 1.5, stall_weight: 0.6, stall_after: 2, writeoff_after: 4, min_minutes: 4, max_minutes: 30 },
        minutes: 14,
        remaining_minutes: 600,
      },
    ) as PlanOut;

    expect(out.skipped).toEqual([{ code: "done", reason: "completed" }]);
    const byCode = Object.fromEntries(out.items.map((i) => [i.code, i]));
    // Partials first; the one closest to completion sorts before the farther one.
    expect(out.items[0]!.code).toBe("partial_near");
    expect(out.items[1]!.code).toBe("partial_far");
    expect(byCode["partial_near"]!.profile).toBe("partial");
    expect(byCode["partial_near"]!.weight).toBe(1.5);
    expect(byCode["partial_near"]!.minutes).toBe(21); // round(14 * 1.5)
    expect(byCode["partial_near"]!.remaining).toBe(1);
    expect(byCode["partial_far"]!.minutes).toBe(21);
    // Fresh hard challenge at base budget, after partials.
    expect(byCode["fresh_hard"]!.profile).toBe("fresh");
    expect(byCode["fresh_hard"]!.minutes).toBe(14);
    expect(out.items.findIndex((i) => i.code === "fresh_hard")).toBe(2);
    // Stalled (2 zero-progress rounds): down-weighted and sorted last.
    expect(byCode["stalled_x2"]!.profile).toBe("stalled");
    expect(byCode["stalled_x2"]!.weight).toBe(0.6);
    expect(byCode["stalled_x2"]!.minutes).toBe(8); // round(14 * 0.6) = 8.4 -> 8
    expect(out.items[out.items.length - 1]!.code).toBe("stalled_x2");
  });

  it("writes off challenges after consecutive zero-progress rounds unless revisiting", () => {
    const input = {
      candidates: [
        { code: "dead_x4", difficulty: "hard", score: 500, flag_count: 1, correct: 0, is_completed: false },
        { code: "alive", difficulty: "easy", score: 100, flag_count: 1, correct: 0, is_completed: false },
      ],
      history: { dead_x4: { attempts: 4, best_correct: 0, zero_progress_streak: 4 } },
      minutes: 14,
      remaining_minutes: 600,
    };
    const skipOut = runPy(
      `${PRELUDE}
pol = s.Policy(writeoff_after=4, revisit_written_off=False)
plan = s.plan_pass([s.Candidate(**c) for c in payload["candidates"]], payload["history"], minutes=payload["minutes"], remaining_minutes=payload["remaining_minutes"], policy=pol)
print(json.dumps({"items": [{"code": i.code} for i in plan.items], "skipped": plan.skipped}))`,
      input,
    ) as PlanOut;
    expect(skipOut.items.map((i) => i.code)).toEqual(["alive"]);
    expect(skipOut.skipped.some((s) => s.code === "dead_x4" && /written off/i.test(s.reason))).toBe(true);

    const revisitOut = runPy(
      `${PRELUDE}
pol = s.Policy(writeoff_after=4, revisit_written_off=True)
plan = s.plan_pass([s.Candidate(**c) for c in payload["candidates"]], payload["history"], minutes=payload["minutes"], remaining_minutes=payload["remaining_minutes"], policy=pol)
print(json.dumps({"items": [{"code": i.code, "minutes": i.minutes, "weight": i.weight} for i in plan.items], "skipped": plan.skipped}))`,
      input,
    ) as PlanOut;
    expect(revisitOut.items.map((i) => i.code)).toEqual(["alive", "dead_x4"]);
    expect(revisitOut.items.find((i) => i.code === "dead_x4")!.weight).toBe(0.6);
    expect(revisitOut.skipped).toEqual([]);
  });

  it("withholds the partial extra budget when driver slack is tight and clamps to remaining time", () => {
    const out = runPy(
      `${PRELUDE}
pol = s.Policy(partial_weight=1.5, min_minutes=4, max_minutes=30)
cands = [s.Candidate(code="p", difficulty="medium", score=1200, flag_count=4, correct=2, is_completed=False)]
tight = s.plan_pass(cands, {}, minutes=14, remaining_minutes=16, policy=pol)
ok = s.plan_pass(cands, {}, minutes=14, remaining_minutes=60, policy=pol)
print(json.dumps({"tight": [{"minutes": i.minutes, "weight": i.weight, "reason": i.reason} for i in tight.items], "ok": [{"minutes": i.minutes, "weight": i.weight} for i in ok.items]}))`,
      {},
    ) as { tight: Array<{ minutes: number; weight: number; reason: string }>; ok: Array<{ minutes: number; weight: number }> };
    // remaining 16 < 14 + 7 + min 4 = 25 -> no extra budget, base 14 clamped to remaining 16 -> 14.
    expect(out.tight[0]!.weight).toBe(1);
    expect(out.tight[0]!.minutes).toBe(14);
    expect(out.tight[0]!.reason).toContain("no slack");
    // With 60 minutes remaining the partial extra applies.
    expect(out.ok[0]!.weight).toBe(1.5);
    expect(out.ok[0]!.minutes).toBe(21);

    // Clamp to remaining minutes when remaining < base.
    const clamped = runPy(
      `${PRELUDE}
pol = s.Policy(min_minutes=4, max_minutes=30)
cands = [s.Candidate(code="f", difficulty="easy", flag_count=1, correct=0, is_completed=False)]
plan = s.plan_pass(cands, {}, minutes=14, remaining_minutes=5, policy=pol)
print(json.dumps({"minutes": plan.items[0].minutes}))`,
      {},
    ) as { minutes: number };
    expect(clamped.minutes).toBe(5);
  });

  it("applies stall down-weighting and write-off to partial challenges stuck without progress", () => {
    const out = runPy(
      `${PRELUDE}
pol = s.Policy(partial_weight=1.5, stall_weight=0.6, stall_after=2, writeoff_after=4, revisit_written_off=False)
cands = [
  s.Candidate(code="p_stuck", difficulty="medium", score=1200, flag_count=4, correct=2, is_completed=False),
  s.Candidate(code="p_fresh", difficulty="medium", score=1200, flag_count=4, correct=1, is_completed=False),
  s.Candidate(code="p_progressing", difficulty="medium", score=1200, flag_count=4, correct=3, is_completed=False),
]
hist = {
  "p_stuck": {"attempts": 5, "best_correct": 2, "zero_progress_streak": 4},
  "p_progressing": {"attempts": 2, "best_correct": 2, "zero_progress_streak": 0},
}
plan = s.plan_pass(cands, hist, minutes=14, remaining_minutes=600, policy=pol)
print(json.dumps({"items": [{"code": i.code, "profile": i.profile, "weight": i.weight, "minutes": i.minutes} for i in plan.items], "skipped": plan.skipped}))`,
      {},
    ) as { items: Array<{ code: string; profile: string; weight: number; minutes: number }>; skipped: Array<{ code: string; reason: string }> };
    // Stuck partial (0 progress x4, writeoff 4) is written off; fresh and progressing partials remain.
    expect(out.skipped.some((s) => s.code === "p_stuck" && /written off/i.test(s.reason))).toBe(true);
    expect(out.items.map((i) => i.code).sort()).toEqual(["p_fresh", "p_progressing"]);
    expect(out.items.find((i) => i.code === "p_fresh")!.profile).toBe("partial");
    expect(out.items.find((i) => i.code === "p_progressing")!.profile).toBe("partial");

    // At stall_after=2 (not yet written off) a stuck partial is down-weighted to stall weight.
    const stalledOut = runPy(
      `${PRELUDE}
pol = s.Policy(partial_weight=1.5, stall_weight=0.6, stall_after=2, writeoff_after=4)
cands = [s.Candidate(code="p_stuck", difficulty="medium", score=1200, flag_count=4, correct=2, is_completed=False)]
hist = {"p_stuck": {"attempts": 3, "best_correct": 2, "zero_progress_streak": 2}}
plan = s.plan_pass(cands, hist, minutes=14, remaining_minutes=600, policy=pol)
print(json.dumps({"items": [{"code": i.code, "profile": i.profile, "weight": i.weight, "minutes": i.minutes} for i in plan.items]}))`,
      {},
    ) as { items: Array<{ code: string; profile: string; weight: number; minutes: number }> };
    expect(stalledOut.items[0]).toMatchObject({ code: "p_stuck", profile: "stalled", weight: 0.6, minutes: 8 });
  });

  it("update_history tracks progress, stalls, best_correct and resets streaks on progress", () => {
    const out = runPy(
      `${PRELUDE}
prior = {"a": {"attempts": 1, "best_correct": 1, "zero_progress_streak": 1}, "b": {"attempts": 3, "best_correct": 0, "zero_progress_streak": 3}}
obs = {
  "a": {"flag_count": 4, "correct_flag_count": 2},   # progress 1 -> 2
  "b": {"flag_count": 1, "correct_flag_count": 0},   # still zero progress
  "c": {"flag_count": 2, "correct_flag_count": 1},   # new partial
  "d": {"flag_count": 1, "correct_flag_count": 1},   # new completed
}
h = s.update_history(prior, actual_or_planned=obs)
print(json.dumps(h))`,
      {},
    ) as Record<string, Record<string, unknown>>;
    expect(out["a"]).toMatchObject({ attempts: 2, best_correct: 2, zero_progress_streak: 0, last_correct: 2, last_flag_count: 4, last_outcome: "partial" });
    expect(out["b"]).toMatchObject({ attempts: 4, best_correct: 0, zero_progress_streak: 4, last_outcome: "partial" });
    // First observed round for a new challenge: accepting 1 flag counts as progress (streak 0).
    expect(out["c"]).toMatchObject({ attempts: 1, best_correct: 1, zero_progress_streak: 0, last_outcome: "partial" });
    expect(out["d"]).toMatchObject({ attempts: 1, best_correct: 1, zero_progress_streak: 0, last_outcome: "completed" });
  });

  it("update_history counts a fresh zero-flag round as a stall and a repeat at the same count as no progress", () => {
    const out = runPy(
      `${PRELUDE}
h = s.update_history({}, actual_or_planned={"z": {"flag_count": 1, "correct_flag_count": 0}})
h = s.update_history(h, actual_or_planned={"z": {"flag_count": 1, "correct_flag_count": 0}})
print(json.dumps(h["z"]))`,
      {},
    ) as Record<string, unknown>;
    expect(out).toMatchObject({ attempts: 2, best_correct: 0, zero_progress_streak: 2, last_outcome: "partial" });
  });

  it("Candidate.from_sdk reads attribute-style SDK objects and tolerates missing fields", () => {
    const out = runPy(
      `${PRELUDE}
class Obj:
    def __init__(self, **kw): self.__dict__.update(kw)
cands = [s.Candidate.from_sdk(o) for o in [
  Obj(unique_code="X-1", difficulty="hard", total_score=1800, flag_count=6, correct_flag_count=2, is_completed=False),
  Obj(uniqueCode="X-2", difficulty="easy", score=100, total_flag_count=1, correct_flags=1, isCompleted=True),
  {"unique_code": "X-3", "difficulty": "medium", "total_score": 1200, "flag_count": "4", "correct_flag_count": "0"},
]]
print(json.dumps([{"code": c.code, "difficulty": c.difficulty, "score": c.score, "flag_count": c.flag_count, "correct": c.correct, "is_completed": c.is_completed} for c in cands]))`,
      {},
    ) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({ code: "X-1", difficulty: "hard", score: 1800, flag_count: 6, correct: 2, is_completed: false });
    expect(out[1]).toEqual({ code: "X-2", difficulty: "easy", score: 100, flag_count: 1, correct: 1, is_completed: true });
    expect(out[2]).toEqual({ code: "X-3", difficulty: "medium", score: 1200, flag_count: 4, correct: 0, is_completed: false });
  });
});

describe("Policy.from_args clamping", () => {
  it("clamps weights and thresholds to safe ranges", () => {
    const out = runPy(
      `${PRELUDE}
class A: pass
a = A(); a.partial_weight = 0.5; a.stall_weight = 3.0; a.stall_after = 0; a.writeoff_after = 0; a.revisit_written_off = False; a.min_minutes = 10; a.max_minutes = 5
p = s.Policy.from_args(a)
print(json.dumps({"partial_weight": p.partial_weight, "stall_weight": p.stall_weight, "stall_after": p.stall_after, "writeoff_after": p.writeoff_after, "min_minutes": p.min_minutes, "max_minutes": p.max_minutes}))`,
      {},
    ) as Record<string, number>;
    expect(out.partial_weight).toBe(1);
    expect(out.stall_weight).toBe(1);
    expect(out.stall_after).toBe(1);
    expect(out.writeoff_after).toBe(1);
    expect(out.min_minutes).toBe(10);
    expect(out.max_minutes).toBe(10);
  });
});
