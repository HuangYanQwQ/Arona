/**
 * Worker-B sandbox test helper: dynamically loads the sibling workers' real modules
 * (`../worker-A/src/tools/*`, `../worker-C/src/controller/submission.ts`,
 * `../worker-A/src/state/artifacts.ts`). At lead integration, those files live in the main
 * repo's `src/tools/*`, `src/controller/submission.ts`, `src/state/artifacts.ts`, so tests that
 * use this helper are sandbox-only. If the sibling sandboxes are unavailable (e.g. after merge),
 * set ARONA_TEST_PEER_SRC=repo and the helper loads from `<repo>/src`.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AronaServices, EvidenceService, StorageManager, SubmissionGate, ToolBuildDeps, ExecRunner } from "../../src/contracts.js";

export interface PeerModules {
  buildTools?: (deps: ToolBuildDeps) => ToolDefinition[];
  COMMANDER_TOOL_NAMES?: readonly string[];
  SPECIALIST_TOOL_NAMES?: readonly string[];
  createEvidenceService?: (deps: { services: AronaServices }) => EvidenceService;
  createSubmissionGate?: (deps: { services: AronaServices; evidence?: EvidenceService }) => SubmissionGate;
  createStorageManager?: (deps: { services: AronaServices }) => StorageManager;
  createExecRunner?: (opts: { binaryPath: string; config: AronaServices["config"]; logger: AronaServices["logger"]; allowNonRootDev?: boolean }) => ExecRunner;
  sourceRoot: string;
}

function pickRoot(): string {
  const env = process.env.ARONA_TEST_PEER_SRC;
  if (env === "repo") return resolve(process.cwd(), "src");
  const cwd = process.cwd();
  const sibling = resolve(cwd, "..", "worker-A", "src");
  if (existsSync(sibling)) return sibling;
  return resolve(cwd, "src");
}

let cached: Promise<PeerModules> | undefined;

/**
 * Load real worker-A/C modules. In the sandbox, worker-A provides tools/index.ts, tools/exec.ts,
 * tools/evidence.ts, state/artifacts.ts; worker-C provides controller/submission.ts.
 * Returns partial modules when a source isn't present.
 */
export function loadPeerModules(): Promise<PeerModules> {
  if (cached) return cached;
  cached = (async () => {
    const root = pickRoot();
    const mods: PeerModules = { sourceRoot: root };
    const load = async (rel: string): Promise<Record<string, unknown> | undefined> => {
      const p = resolve(root, rel);
      if (!existsSync(p)) return undefined;
      try {
        return (await import(/* @vite-ignore */ p)) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    };
    const [tools, exec, evidence, artifacts] = await Promise.all([
      load("tools/index.ts"),
      load("tools/exec.ts"),
      load("tools/evidence.ts"),
      load("state/artifacts.ts"),
    ]);
    // Submission gate is owned by worker-C in the sandbox; fall back to repo path.
    let submission = await load("controller/submission.ts");
    if (!submission) {
      const wc = resolve(process.cwd(), "..", "worker-C", "src", "controller", "submission.ts");
      if (existsSync(wc)) {
        try {
          submission = (await import(/* @vite-ignore */ wc)) as Record<string, unknown>;
        } catch {
          submission = undefined;
        }
      }
    }
    if (tools) {
      mods.buildTools = tools["buildTools"] as PeerModules["buildTools"];
      mods.COMMANDER_TOOL_NAMES = tools["COMMANDER_TOOL_NAMES"] as readonly string[] | undefined;
      mods.SPECIALIST_TOOL_NAMES = tools["SPECIALIST_TOOL_NAMES"] as readonly string[] | undefined;
    }
    if (exec) mods.createExecRunner = exec["createExecRunner"] as PeerModules["createExecRunner"];
    if (evidence) mods.createEvidenceService = evidence["createEvidenceService"] as PeerModules["createEvidenceService"];
    if (artifacts) mods.createStorageManager = artifacts["createStorageManager"] as PeerModules["createStorageManager"];
    if (submission) mods.createSubmissionGate = submission["createSubmissionGate"] as PeerModules["createSubmissionGate"];
    return mods;
  })();
  return cached;
}

