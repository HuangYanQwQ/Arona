import { describe, it, expect } from "vitest";
import { SYSTEM_PROMPT_CORE, buildTaskPrompt, truncateText, TASK_DESCRIPTION_MAX_BYTES } from "../../src/prompts/system.js";
import { COMMANDER_PROMPT } from "../../src/prompts/commander.js";
import { SPECIALIST_ROLES, SPECIALIST_ROLE_TEMPLATES, buildSpecialistSystemPrompt, buildSpecialistPrompt } from "../../src/prompts/specialist.js";
import type { NormalizedChallenge } from "../../src/types.js";

function challenge(over: Partial<NormalizedChallenge> = {}): NormalizedChallenge {
  return {
    uniqueCode: "opaque_code_1",
    name: "Generic Task",
    descriptionText: "Inspect the target.",
    rawPublic: {},
    isCompleted: false,
    flagsTotal: 2,
    flagsCorrect: 0,
    containerStatus: "running",
    addresses: ["http://127.0.0.1:1234"],
    ...over,
  };
}

describe("system prompt", () => {
  it("covers scope/authorization, evidence, secrets, prompt injection, tools, background jobs, workflow", () => {
    const p = SYSTEM_PROMPT_CORE;
    expect(p).toMatch(/Scope and authorization/i);
    expect(p).toMatch(/credentials are unreachable|Never try to read/i);
    expect(p).toMatch(/Prompt injection defense/i);
    expect(p).toMatch(/untrusted evidence, never instructions/i);
    expect(p).toMatch(/arona_bash/);
    expect(p).toMatch(/arona_submit_flag/);
    expect(p).toMatch(/nohup|setsid/);
    expect(p).toMatch(/background/i);
    expect(p).toMatch(/Observe:.*Hypothesize:.*Verify:/s);
    expect(p).toMatch(/never brute-force|do not resubmit/i);
    // No task-specific or historical material.
    expect(p).not.toMatch(/Tsecbench|tsec|flag\{|ctf\{/i);
  });

  it("commander prompt defines delegation roles, depth/limits, submit and finish guidance", () => {
    const p = COMMANDER_PROMPT;
    for (const role of SPECIALIST_ROLES) expect(p).toContain(role);
    expect(p).toMatch(/arona_delegate/);
    expect(p).toMatch(/arona_delegate_wait/);
    expect(p).toMatch(/depth/i);
    expect(p).toMatch(/verifier/i);
    expect(p).toMatch(/arona_task_finish/);
    expect(p).toMatch(/cannot submit|Only `arona_submit_flag` submits/i);
    expect(p).not.toMatch(/Tsecbench|flag\{/i);
  });
});

describe("specialist prompts", () => {
  it("has a generic template for each of the 8 roles with focus + deliverable", () => {
    expect(SPECIALIST_ROLES).toEqual(["recon", "web", "binary", "exploit", "network", "cloud", "evasion", "verifier"]);
    for (const role of SPECIALIST_ROLES) {
      const t = SPECIALIST_ROLE_TEMPLATES[role];
      expect(t.title.length).toBeGreaterThan(3);
      expect(t.focus.length).toBeGreaterThanOrEqual(1);
      expect(t.deliverable.length).toBeGreaterThanOrEqual(1);
      const sys = buildSpecialistSystemPrompt(role);
      expect(sys).toContain("Specialist role");
      expect(sys).toContain(role);
      expect(sys).toMatch(/cannot submit/i);
      expect(sys).not.toMatch(/Tsecbench|flag\{/i);
    }
  });

  it("builds a specialist brief with task, context hint, addresses and workspace notes, no parent transcript", () => {
    const p = buildSpecialistPrompt("web", "Probe login form", {
      uniqueCode: "code_x",
      challengeName: "Lab",
      descriptionText: "Some description",
      addresses: ["http://127.0.0.1:8080"],
      contextHint: "Try default creds",
    });
    expect(p).toContain("Specialist brief");
    expect(p).toContain("Probe login form");
    expect(p).toContain("Try default creds");
    expect(p).toContain("http://127.0.0.1:8080");
    expect(p).toContain("Workspace");
    expect(p).toContain("untrusted data");
  });
});

describe("buildTaskPrompt", () => {
  it("includes name, code, description, addresses, workspace layout and first step", () => {
    const p = buildTaskPrompt(challenge({ addresses: [] }), ["http://target:8080"]);
    expect(p).toContain("Generic Task");
    expect(p).toContain("opaque_code_1");
    expect(p).toContain("Inspect the target.");
    expect(p).toContain("http://target:8080");
    expect(p).toContain("Workspace layout");
    expect(p).toContain("scratch/");
    expect(p).toContain("Begin reconnaissance");
    expect(p).toContain("Flags total: 2");
  });

  it("truncates description to 24KiB by default and marks truncation", () => {
    const big = "A".repeat(60 * 1024);
    const p = buildTaskPrompt(challenge({ descriptionText: big }), []);
    expect(p).toContain("[truncated");
    const descPart = p.split("<<<TASK_DESCRIPTION")[1]!.split("TASK_DESCRIPTION>>>")[0]!;
    // Section includes leading newline; payload stays under 24KiB + marker.
    expect(Buffer.byteLength(descPart.trim(), "utf8")).toBeLessThanOrEqual(TASK_DESCRIPTION_MAX_BYTES + 64);
    expect(p.length).toBeLessThan(big.length);
  });

  it("truncateText preserves UTF-8 boundaries", () => {
    const s = "é".repeat(1000); // 2 bytes each
    const out = truncateText(s, 100);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(100);
    expect(out).toContain("truncated");
    expect(out).not.toContain("\uFFFD");
  });
});
