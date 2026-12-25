/**
 * Tests `runMockE2E()` (the CLI `arona mock-e2e` entry point) in the worker sandbox.
 * Because the real tool layer lives in ../worker-A/src/tools/index.ts during parallel work,
 * this test builds a toolFactory that delegates to worker-A's buildTools (real tools) and
 * real executor/gate/storage, with fake-arona-exec as the executor. In the merged repo,
 * `runMockE2E()` resolves `src/tools/index.ts` directly and needs no injection.
 */
import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { runMockE2E } from "../../src/agent/mock-e2e.js";
import { loadPeerModules } from "../helpers/peer-imports.js";

const FAKE_EXEC = resolve(process.cwd(), "tests", "scripts", "fake-arona-exec.mjs");
const realToolsAvailable = async (): Promise<boolean> => {
  if (!existsSync(resolve(process.cwd(), "tests", "scripts", "fake-arona-exec.mjs"))) return false;
  const peer = await loadPeerModules();
  return Boolean(peer.buildTools && peer.createEvidenceService && peer.createSubmissionGate && peer.createStorageManager && peer.createExecRunner);
};

describe("runMockE2E", () => {
  it("runs the full mocked pipeline deterministically and reports ok=true", async () => {
    const available = await realToolsAvailable();
    if (!available) {
      console.warn("[mock-e2e test] real tool layer not available in sandbox; skipping");
      return;
    }
    const peer = await loadPeerModules();
    // Sandbox-only wiring: the real tool/submission/storage modules live in sibling worker dirs.
    // In the merged repo they resolve from src/tools etc. and these overrides are unnecessary.
    const result = await runMockE2E({
      mockExec: true,
      logLevel: "warn",
      toolFactory: peer.buildTools!,
      timeoutMs: 60_000,
      runnerDepsOverrides: {
        execRunnerFactory: (c) => peer.createExecRunner!({ binaryPath: c.binaryPath, config: c.config, logger: c.logger, allowNonRootDev: true }),
        evidenceFactory: (c) => peer.createEvidenceService!({ services: c.services }),
        submissionFactory: (c, ev) => peer.createSubmissionGate!({ services: c.services, evidence: ev }),
        storageFactory: (c) => peer.createStorageManager!({ services: c.services }),
      },
    });
    expect(result.ok).toBe(true);
    expect(result.report["ok"]).toBe(true);
    const run = result.report["run"] as { status: string; taskStatus: string; flagsAccepted: number; flagsSubmitted: number };
    expect(run.status).toBe("completed");
    expect(run.taskStatus).toBe("completed");
    expect(run.flagsAccepted).toBe(1);
    expect(run.flagsSubmitted).toBe(1);
    const bench = result.report["benchmark"] as { started: string[]; closed: string[]; submits: Array<{ accepted: boolean }>; headerChecksOk: boolean };
    expect(bench.started).toEqual(["mock_web_lab"]);
    expect(bench.closed).toEqual(["mock_web_lab"]);
    expect(bench.submits.length).toBe(1);
    expect(bench.submits[0]!.accepted).toBe(true);
    expect(bench.headerChecksOk).toBe(true);
    const model = result.report["model"] as { reasoningEffortMax: boolean; builtinLeak: boolean; authHeaderRedacted: boolean; requests: number };
    expect(model.reasoningEffortMax).toBe(true);
    expect(model.builtinLeak).toBe(false);
    expect(model.authHeaderRedacted).toBe(true);
    expect(model.requests).toBeGreaterThanOrEqual(5);
    const hygiene = result.report["hygiene"] as { logsRedacted: boolean; authHeadersRedacted: boolean };
    expect(hygiene.logsRedacted).toBe(true);
    expect(hygiene.authHeadersRedacted).toBe(true);
    const dbInfo = result.report["db"] as { evidence: number; accepted: number; rejected: number; jobs: Array<{ role: string; status: string }>; sessions: Array<{ role: string; status: string }> };
    expect(dbInfo.accepted).toBe(1);
    expect(dbInfo.rejected).toBe(0);
    expect(dbInfo.evidence).toBeGreaterThanOrEqual(2);
    expect(dbInfo.jobs.length).toBe(1);
    expect(dbInfo.jobs[0]!.role).toBe("verifier");
    expect(dbInfo.jobs[0]!.status).toBe("done");
    expect(dbInfo.sessions.some((s) => s.role === "commander" && s.status === "completed")).toBe(true);
    expect(dbInfo.sessions.some((s) => s.role === "specialist" && s.status === "completed")).toBe(true);
    // Serialized report must not contain the placeholder key/token.
    const json = JSON.stringify(result.report);
    expect(json).not.toContain("mock-llm-key-placeholder-e2e");
    expect(json).not.toContain("mock-e2e-benchmark-token-placeholder");
    expect(json).not.toContain("flag{");
  }, 120_000);
});
