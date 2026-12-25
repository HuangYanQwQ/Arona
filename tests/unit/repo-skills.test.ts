/**
 * Verifies the repository's real `skills/` set loads into an Arona commander session:
 * 11 skills indexed in the system prompt, no ambient personal discovery, builtins inactive.
 */
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createAronaModelRuntime } from "../../src/agent/provider.js";
import { createAronaSession, EXPECTED_COMMANDER_TOOLS, resolveSkillsDir } from "../../src/agent/session-factory.js";
import { makeTestContext } from "../mock/helpers.js";
import type { ChallengeContext, ToolBuildDeps } from "../../src/contracts.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";

const ROOT = process.cwd();
const SKILLS = join(ROOT, "skills");

function fakeToolFactory(_deps: ToolBuildDeps): ToolDefinition[] {
  return EXPECTED_COMMANDER_TOOLS.map((name) => ({
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} } as never,
    async execute() {
      return { content: [{ type: "text" as const, text: "{}" }], details: {} };
    },
  }));
}

describe("repo skills", () => {
  it("loads the 11 repository skills into the system prompt index", async () => {
    if (!existsSync(SKILLS)) {
      expect.fail("skills/ directory missing");
    }
    const ctx = makeTestContext();
    const rt = await createAronaModelRuntime(ctx.config, { redactor: ctx.redactor });
    try {
      const dir = resolveSkillsDir({ skillsDir: SKILLS, projectRoot: ROOT });
      expect(dir).toBe(SKILLS);
      const ws = join(ctx.dir, "work", "repo-skills-test");
      for (const d of ["scratch", "artifacts", "home", "tmp"]) mkdirSync(join(ws, d), { recursive: true });
      const logs = join(ctx.config.runtime.stateDir, "logs", "repo-skills-test");
      const sessions = join(ctx.config.runtime.stateDir, "sessions");
      mkdirSync(logs, { recursive: true });
      mkdirSync(sessions, { recursive: true });
      const challenge: ChallengeContext = {
        runId: "run-skills",
        challengeId: "repo-skills-test",
        challenge: { uniqueCode: "sk", rawPublic: {}, isCompleted: false, flagsTotal: null, flagsCorrect: null, containerStatus: null, addresses: [] },
        workspace: { root: ws, scratch: join(ws, "scratch"), artifacts: join(ws, "artifacts"), home: join(ws, "home"), tmp: join(ws, "tmp"), logs },
        sessionDir: sessions,
        deadlineMs: Date.now() + 60_000,
        toolUid: 20001,
        toolGid: 20001,
      };
      const res = await createAronaSession(
        { services: { config: ctx.config, db: ctx.db, logger: ctx.logger, redactor: ctx.redactor, benchmark: null as never, runId: "run-skills" }, config: ctx.config, runtime: rt.runtime, model: rt.model, toolFactory: fakeToolFactory, skillsDir: SKILLS },
        {
          role: "commander",
          challenge,
          sessionId: "sess-skills",
          executor: { execute: async () => { throw new Error("not used"); } },
          evidence: { bindToolCall() {}, recordCommandOutput() { throw new Error("x"); }, recordFile() { throw new Error("x"); }, recordFromToolCall() { throw new Error("x"); }, list: () => [], get: () => undefined },
          submission: { submit: async () => { throw new Error("x"); } },
          storage: { perTaskLimitBytes: 1, totalLimitBytes: 1, reserve() {}, registerArtifact: () => null, usedBytes: () => 0, totalUsedBytes: () => 0, gc: () => 0 },
          agentDirRoot: join(ctx.dir, "agentdir"),
        },
      );
      try {
        const sys = res.handle.session.systemPrompt;
        expect(sys).toContain("<available_skills>");
        for (const name of [
          "web-recon-and-vuln-scanning",
          "binary-analysis-and-exploitation",
          "exploit-development-workflow",
          "multi-stage-pivot-and-tunneling",
          "cloud-attack-surface",
          "evasion-and-payload-encoding",
          "interactive-shells-and-background-jobs",
          "evidence-and-submission-discipline",
          "web-browser-automation",
          "delegation-and-specialist-coordination",
          "task-triage-and-hypothesis-tracking",
        ]) {
          expect(sys).toContain(`<name>${name}</name>`);
        }
        expect([...res.handle.activeTools].sort()).toEqual([...EXPECTED_COMMANDER_TOOLS].sort());
        expect(res.handle.activeTools).not.toContain("bash");
        expect(res.handle.activeTools).not.toContain("read");
      } finally {
        res.handle.dispose();
      }
    } finally {
      await rt.dispose();
      ctx.cleanup();
    }
  });
});
