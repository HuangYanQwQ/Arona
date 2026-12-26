import { describe, it, expect } from "vitest";
import { computeRunDeadline, allocateTaskBudget, computeSessionLimits, makeTracker, SessionBudget } from "../../src/controller/budgets.js";

describe("budgets", () => {
  it("computes run deadline with bounded teardown reserve", () => {
    const d = computeRunDeadline(1000, 60, 30);
    expect(d.deadlineMs).toBe(61000);
    expect(d.teardownReserveMs).toBe(12000); // 20% cap
  });

  it("allocates task budget from remaining time / pending tasks", () => {
    const now = 10_000;
    const d = computeRunDeadline(now, 600, 30); // deadline 610000, reserve 30000, useful 580000
    const b = allocateTaskBudget(d, now, 2, { maxTaskSeconds: 1800 });
    // useful end 580000 - now 10000 = 570000 remaining; /2 = 285000; *0.9 = 256500ms
    expect(b.deadlineMs).toBe(now + 256_500);
    expect(b.grantedSeconds).toBe(256);
    expect(b.maxTurns).toBeGreaterThan(4);
  });

  it("never exceeds run deadline and floors at zero when expired", () => {
    const now = 10_000;
    const d = computeRunDeadline(now, 60, 30); // deadline 70000, reserve 12000 → useful 58000
    const b = allocateTaskBudget(d, now, 1, { maxTaskSeconds: 9999 });
    expect(b.deadlineMs).toBeLessThanOrEqual(d.deadlineMs);
    const late = allocateTaskBudget(d, 70_000, 1);
    expect(late.grantedSeconds).toBe(0);
    expect(late.deadlineMs).toBeLessThanOrEqual(d.deadlineMs);
  });

  it("caps large budget at maxTaskSeconds", () => {
    const d = computeRunDeadline(0, 100000, 0);
    const b = allocateTaskBudget(d, 0, 1, { minTaskSeconds: 15, maxTaskSeconds: 1800 });
    expect(b.grantedSeconds).toBeLessThanOrEqual(1800);
  });

  it("tracker expiry", () => {
    const t = makeTracker(5000);
    expect(t.remainingMs(4000)).toBe(1000);
    expect(t.isExpired(5000)).toBe(true);
    expect(t.canStartNewTask(4999)).toBe(true);
  });

  it("session budget soft/hard thresholds", () => {
    const b = new SessionBudget({ maxTurns: 4, maxTokens: 1000 });
    b.addTurn();
    b.addUsage(500, 200);
    expect(b.isSoftExceeded()).toBe(false);
    b.addUsage(300, 0);
    expect(b.totalTokens).toBe(1000);
    expect(b.isSoftExceeded()).toBe(true);
    expect(b.isHardExceeded()).toBe(false);
    b.addUsage(400, 200);
    expect(b.isHardExceeded()).toBe(true);
  });
});

describe("computeSessionLimits calibration (P1-1)", () => {
  it("gives long tasks enough turns (1800s -> >= 120 turns) and clamps tiny/huge windows", () => {
    const long = computeSessionLimits(1800);
    expect(long.maxTurns).toBeGreaterThanOrEqual(120);
    expect(long.maxTurns).toBeLessThanOrEqual(240);
    expect(long.maxTokens).toBe(14_400_000); // 1800 * 8000, under the 24M cap
    // 10-minute solve round: 600s -> 83 turns (old formula gave 28).
    const medium = computeSessionLimits(600);
    expect(medium.maxTurns).toBe(83);
    expect(medium.maxTokens).toBe(4_800_000);
    // Tiny window floors at 12 turns / 400k tokens.
    expect(computeSessionLimits(5)).toEqual({ maxTurns: 12, maxTokens: 400_000 });
    // Huge window caps at 240 turns / 24M tokens.
    expect(computeSessionLimits(7 * 24 * 3600)).toEqual({ maxTurns: 240, maxTokens: 24_000_000 });
  });

  it("allocateTaskBudget uses the calibrated limits consistently", () => {
    const d = computeRunDeadline(0, 100000, 0);
    const b = allocateTaskBudget(d, 0, 1, { minTaskSeconds: 15, maxTaskSeconds: 1800 });
    expect(b.grantedSeconds).toBe(1800);
    const lim = computeSessionLimits(b.grantedSeconds);
    expect(b.maxTurns).toBe(lim.maxTurns);
    expect(b.maxTokens).toBe(lim.maxTokens);
  });
});
