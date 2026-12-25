import { describe, it, expect } from "vitest";
import { computeRunDeadline, allocateTaskBudget, makeTracker, SessionBudget } from "../../src/controller/budgets.js";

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
