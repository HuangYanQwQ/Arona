/**
 * Fake tool definitions for worker-B tests (stand-in for worker-A's src/tools/index.ts).
 * Implements the ToolBuildDeps contract with real DB / evidence-style behavior so the
 * commander runner can be tested in isolation before tool-layer integration.
 * NOT part of production code.
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomId, nowIso } from "../../src/state/db.js";
import type { ToolBuildDeps } from "../../src/contracts.js";
import type { AronaToolResult } from "../../src/types.js";
import { EXPECTED_COMMANDER_TOOLS, EXPECTED_SPECIALIST_TOOLS } from "../../src/agent/session-factory.js";

export interface FakeToolState {
  bashCalls: Array<{ toolCallId: string; command: string; background?: boolean; timeout_s?: number }>;
  submitCalls: Array<{ candidate: string; evidenceIds: string[]; rationale: string; confirmedByVerifier?: boolean }>;
  finishCalls: Array<{ status: string; summary: string }>;
  delegateCalls: Array<{ role: string; task: string; contextHint?: string }>;
  delegateWaitCalls: Array<{ jobId: string; timeoutMs?: number }>;
  evidenceCalls: Array<{ kind: string; toolCallId?: string; relativePath?: string; note?: string }>;
  /** Configurable behavior hooks. */
  bashHandler?: (args: { command: string; timeout_s?: number; background?: boolean }, toolCallId: string) => AronaToolResult | Promise<AronaToolResult>;
  submitOutcome?: "accepted" | "rejected" | "gate_rejected" | "auth_error" | "ambiguous";
  recordEvidenceFails?: boolean;
  bashDelayMs?: number;
  /** Scripted queue of bash results consumed in order before bashHandler. */
  bashScript?: AronaToolResult[];
}

export function makeFakeToolState(): FakeToolState {
  return { bashCalls: [], submitCalls: [], finishCalls: [], delegateCalls: [], delegateWaitCalls: [], evidenceCalls: [] };
}

function asToolResult(r: AronaToolResult): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  return { content: [{ type: "text", text: JSON.stringify(r) }], details: r as unknown as Record<string, unknown> };
}

/** Build fake tools that behave like the real tool layer contract. */
export function buildFakeTools(deps: ToolBuildDeps, state: FakeToolState): ToolDefinition[] {
  const { services, challenge, role, sessionId } = deps;
  const db = services.db;
  const challengeId = challenge.challengeId;

  // Per-challenge evidence store via DB rows (kind/source/snippet).
  const recordEvidence = (input: {
    toolCallId: string;
    kind: "command_output" | "file" | "http" | "observation";
    relativePath?: string;
    note?: string;
    snippet?: string;
    sha256?: string;
    artifactPath?: string;
  }): AronaToolResult => {
    if (state.recordEvidenceFails) {
      return { ok: false, summary: "evidence record failed (simulated)", error: "EVIDENCE_WRITE_FAILED" };
    }
    const dbRow = db.listEvidence(challengeId).find((r) => r.source_tool_call_id === input.toolCallId && r.kind === input.kind && (r.path ?? undefined) === input.relativePath);
    if (dbRow) return { ok: true, summary: `existing evidence ${dbRow.id}`, evidence_ids: [dbRow.id], data: { evidence_id: dbRow.id } };
    const id = randomId("ev_");
    const snippet = (input.snippet ?? input.note ?? `evidence for ${input.kind}`).slice(0, 4096);
    db.insertEvidence({
      id,
      challenge_id: challengeId,
      kind: input.kind,
      source: `tool:${input.toolCallId}`,
      source_tool_call_id: input.toolCallId,
      path: input.relativePath ?? input.artifactPath ?? null,
      sha256: input.sha256 ?? null,
      snippet,
      confidence: input.kind === "observation" ? "observed" : "verified",
      created_at: nowIso(),
    });
    return { ok: true, summary: `recorded ${input.kind} evidence ${id}`, evidence_ids: [id], data: { evidence_id: id }, artifacts: input.relativePath ? [input.relativePath] : undefined };
  };

  // Validate that a toolCallId exists in DB tool_calls or matches a bash call recorded by this fake.
  const bash = defineTool({
    name: "arona_bash",
    label: "bash",
    description: "Run a shell command in the workspace (fake for tests).",
    parameters: Type.Object({
      command: Type.String(),
      timeout_s: Type.Optional(Type.Number()),
      background: Type.Optional(Type.Boolean()),
    }),
    async execute(toolCallId, params, signal) {
      state.bashCalls.push({ toolCallId, command: params.command, ...(params.background !== undefined ? { background: params.background } : {}), ...(params.timeout_s !== undefined ? { timeout_s: params.timeout_s } : {}) });
      // Record a tool_calls row like the real tool layer does.
      try {
        db.insertToolCall({
          id: toolCallId,
          challenge_id: challengeId,
          session_id: sessionId,
          tool_name: "arona_bash",
          args_summary: JSON.stringify({ command: params.command.slice(0, 200) }),
          result_summary: "fake bash",
          artifact_path: `logs/${toolCallId}.txt`,
          sha256: null,
          created_at: nowIso(),
        });
      } catch {
        /* duplicate id ok */
      }
      if (state.bashDelayMs && state.bashDelayMs > 0) {
        // Honor the tool abort signal like real arona_bash (exec runner kills the child).
        const aborted = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), state.bashDelayMs);
          const onAbort = (): void => {
            clearTimeout(t);
            resolve(true);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        if (aborted) return asToolResult({ ok: false, summary: "command aborted", error: "ABORTED", data: { tool_call_id: toolCallId } });
      }
      let res: AronaToolResult;
      if (state.bashScript && state.bashScript.length > 0) res = state.bashScript.shift()!;
      else if (state.bashHandler) res = await state.bashHandler({ command: params.command, timeout_s: params.timeout_s, background: params.background }, toolCallId);
      else res = { ok: true, summary: `ran: ${params.command}`, exit_code: 0, data: { stdout: "ok" } };
      return asToolResult({ ...res, data: { ...(typeof res.data === "object" && res.data !== null && !Array.isArray(res.data) ? res.data : {}), tool_call_id: toolCallId } });
    },
  });

  const read = defineTool({
    name: "arona_read",
    label: "read",
    description: "Read a workspace-relative file (fake).",
    parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
    async execute(toolCallId, params) {
      return asToolResult({ ok: true, summary: `read ${params.path}`, data: { path: params.path, content: "", tool_call_id: toolCallId } });
    },
  });
  const write = defineTool({
    name: "arona_write",
    label: "write",
    description: "Write a workspace-relative file (fake).",
    parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    async execute(toolCallId, params) {
      return asToolResult({ ok: true, summary: `wrote ${params.path} (${params.content.length} chars)`, data: { path: params.path, tool_call_id: toolCallId } });
    },
  });
  const edit = defineTool({
    name: "arona_edit",
    label: "edit",
    description: "Edit a workspace-relative file (fake).",
    parameters: Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }),
    async execute(toolCallId, params) {
      return asToolResult({ ok: true, summary: `edited ${params.path}`, data: { path: params.path, tool_call_id: toolCallId } });
    },
  });
  const ls = defineTool({
    name: "arona_ls",
    label: "ls",
    description: "List a workspace-relative directory (fake).",
    parameters: Type.Object({ path: Type.Optional(Type.String()) }),
    async execute(toolCallId, params) {
      return asToolResult({ ok: true, summary: `ls ${params.path ?? "."}`, data: { tool_call_id: toolCallId } });
    },
  });
  const grep = defineTool({
    name: "arona_grep",
    label: "grep",
    description: "Search workspace files (fake).",
    parameters: Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()) }),
    async execute(toolCallId, params) {
      return asToolResult({ ok: true, summary: `grep ${params.pattern}`, data: { tool_call_id: toolCallId } });
    },
  });

  const record = defineTool({
    name: "arona_record_evidence",
    label: "record evidence",
    description: "Record evidence bound to a tool call or workspace file.",
    parameters: Type.Object({
      kind: Type.String(),
      tool_call_id: Type.Optional(Type.String()),
      relative_path: Type.Optional(Type.String()),
      note: Type.Optional(Type.String()),
      confidence: Type.Optional(Type.String()),
    }),
    async execute(toolCallId, params) {
      state.evidenceCalls.push({ kind: params.kind, ...(params.tool_call_id ? { toolCallId: params.tool_call_id } : {}), ...(params.relative_path ? { relativePath: params.relative_path } : {}), ...(params.note ? { note: params.note } : {}) });
      const sourceToolCallId = params.tool_call_id ?? toolCallId;
      const kind = params.kind === "file" || params.kind === "http" || params.kind === "observation" || params.kind === "command_output" ? params.kind : "observation";
      const res = recordEvidence({
        toolCallId: sourceToolCallId,
        kind,
        ...(params.relative_path ? { relativePath: params.relative_path } : {}),
        ...(params.note ? { note: params.note } : {}),
      });
      return asToolResult({ ...res, data: { ...(typeof res.data === "object" && res.data !== null ? res.data : {}), tool_call_id: sourceToolCallId } });
    },
  });

  const listEvidence = defineTool({
    name: "arona_list_evidence",
    label: "list evidence",
    description: "List evidence recorded for this task.",
    parameters: Type.Object({ kind: Type.Optional(Type.String()) }),
    async execute(toolCallId) {
      const rows = db.listEvidence(challengeId);
      return asToolResult({ ok: true, summary: `${rows.length} evidence record(s)`, evidence_ids: rows.map((r) => r.id), data: { evidence_ids: rows.map((r) => r.id), count: rows.length, tool_call_id: toolCallId } });
    },
  });

  const taskStatus = defineTool({
    name: "arona_task_status",
    label: "task status",
    description: "Get current budget/status.",
    parameters: Type.Object({}),
    async execute(toolCallId) {
      const status = deps.getStatus?.() ?? { status: "active", flagsAccepted: 0, flagsSubmitted: 0, turns: 0, remainingMs: Math.max(0, challenge.deadlineMs - Date.now()) };
      return asToolResult({ ok: true, summary: `status=${status.status} accepted=${status.flagsAccepted} submitted=${status.flagsSubmitted}`, data: { ...status, tool_call_id: toolCallId } });
    },
  });

  const tools: ToolDefinition[] = [bash, read, write, edit, ls, grep, record, listEvidence, taskStatus];

  if (role === "commander") {
    const submit = defineTool({
      name: "arona_submit_flag",
      label: "submit flag",
      description: "Submit a candidate answer with evidence ids.",
      parameters: Type.Object({
        candidate: Type.String(),
        evidence_ids: Type.Array(Type.String()),
        rationale: Type.String(),
        confirmed_by_verifier: Type.Optional(Type.Boolean()),
      }),
      async execute(toolCallId, params) {
        state.submitCalls.push({ candidate: params.candidate, evidenceIds: params.evidence_ids, rationale: params.rationale, ...(params.confirmed_by_verifier !== undefined ? { confirmedByVerifier: params.confirmed_by_verifier } : {}) });
        const outcome = state.submitOutcome ?? "accepted";
        // Route through the submission gate when provided (mirrors the real tool layer: AuthError is
        // thrown by the gate, observed by the commander wrapper, and reported to the model).
        if (deps.submission) {
          try {
            const r = await deps.submission.submit(challengeId, challenge.challenge.uniqueCode, {
              candidate: params.candidate,
              evidenceIds: params.evidence_ids,
              rationale: params.rationale,
              ...(params.confirmed_by_verifier !== undefined ? { confirmedByVerifier: params.confirmed_by_verifier } : {}),
            }, { deadlineMs: challenge.deadlineMs });
            const ok = r.receipt.inferredResult === "accepted";
            return asToolResult({ ok, summary: r.message, evidence_ids: params.evidence_ids, data: { result: r.receipt.inferredResult, tool_call_id: toolCallId } });
          } catch (e) {
            return asToolResult({ ok: false, summary: `submission failed: ${e instanceof Error ? e.message : String(e)}`, error: e instanceof Error ? e.name : "SUBMIT_ERROR", data: { tool_call_id: toolCallId } });
          }
        }
        // Fallback (no gate): mirror the ledger directly.
        if (outcome === "auth_error") {
          const err = new Error("Benchmark auth failed (HTTP 401)");
          err.name = "AuthError";
          return asToolResult({ ok: false, summary: "submission failed: authentication error", error: "AuthError", data: { tool_call_id: toolCallId } });
        }
        // Mirror the real submission gate's DB ledger row so the commander can derive counts.
        const hash = `hash_${params.candidate}`;
        const existing = db.getSubmissionByHash(challengeId, hash);
        if (existing) {
          return asToolResult({ ok: true, summary: "duplicate submission rejected", data: { result: "duplicate", tool_call_id: toolCallId } });
        }
        const inferred = outcome === "rejected" || outcome === "gate_rejected" ? outcome : outcome === "ambiguous" ? "ambiguous" : "accepted";
        db.claimSubmission({
          id: randomId("sub_"),
          challenge_id: challengeId,
          candidate_hash: hash,
          evidence_ids_json: JSON.stringify(params.evidence_ids),
          request_id: randomId("req_"),
          response_json: JSON.stringify({ status: inferred }),
          inferred_result: inferred,
          rationale: params.rationale,
          created_at: nowIso(),
        });
        if (inferred === "accepted") {
          const ch = db.getChallenge(challenge.runId, challenge.challenge.uniqueCode);
          if (ch) {
            const correct = (ch.flags_correct ?? 0) + 1;
            db.updateChallengeStatus(challenge.runId, challenge.challenge.uniqueCode, "ACTIVE", { flagsCorrect: correct });
          }
        }
        return asToolResult({ ok: inferred === "accepted", summary: `submission ${inferred}`, evidence_ids: params.evidence_ids, data: { result: inferred, tool_call_id: toolCallId } });
      },
    });

    const taskFinish = defineTool({
      name: "arona_task_finish",
      label: "task finish",
      description: "Signal task completion with status + summary.",
      parameters: Type.Object({ status: Type.String(), summary: Type.String() }),
      async execute(toolCallId, params) {
        state.finishCalls.push({ status: params.status, summary: params.summary });
        const status = params.status === "failed" ? "failed" : params.status === "budget_exhausted" ? "budget_exhausted" : params.status === "partial" ? "partial" : "completed";
        try {
          deps.onFinish?.({ status, summary: params.summary });
        } catch {
          /* ignore */
        }
        return asToolResult({ ok: true, summary: `finish recorded: ${status}`, data: { status, tool_call_id: toolCallId } });
      },
    });

    const delegate = defineTool({
      name: "arona_delegate",
      label: "delegate",
      description: "Enqueue a specialist job.",
      parameters: Type.Object({ role: Type.String(), task: Type.String(), context_hint: Type.Optional(Type.String()) }),
      async execute(toolCallId, params) {
        state.delegateCalls.push({ role: params.role, task: params.task, ...(params.context_hint ? { contextHint: params.context_hint } : {}) });
        if (!deps.delegate) return asToolResult({ ok: false, summary: "delegation unavailable", error: "NO_DELEGATE" });
        try {
          const r = await deps.delegate.enqueue({ role: params.role as never, task: params.task, ...(params.context_hint ? { contextHint: params.context_hint } : {}) });
          return asToolResult({ ok: true, summary: `delegated ${params.role} job=${r.jobId}`, data: { job_id: r.jobId, status: r.status, tool_call_id: toolCallId } });
        } catch (e) {
          return asToolResult({ ok: false, summary: `delegate rejected: ${e instanceof Error ? e.message : String(e)}`, error: e instanceof Error ? e.name : "DELEGATE_ERROR", data: { tool_call_id: toolCallId } });
        }
      },
    });

    const delegateWait = defineTool({
      name: "arona_delegate_wait",
      label: "delegate wait",
      description: "Wait for a specialist job and return its summary + evidence ids.",
      parameters: Type.Object({ job_id: Type.String(), timeout_s: Type.Optional(Type.Number()) }),
      async execute(toolCallId, params) {
        const timeoutMs = params.timeout_s !== undefined ? Math.round(params.timeout_s * 1000) : 1000;
        state.delegateWaitCalls.push({ jobId: params.job_id, ...(params.timeout_s !== undefined ? { timeoutMs } : {}) });
        if (!deps.delegate) return asToolResult({ ok: false, summary: "delegation unavailable", error: "NO_DELEGATE" });
        const r = await deps.delegate.wait(params.job_id, timeoutMs);
        return asToolResult({ ok: r.status === "done", summary: r.status === "done" ? (r.summary ?? "") : `job ${r.jobId} status=${r.status}${r.error ? ` error=${r.error}` : ""}`, evidence_ids: r.evidenceIds ?? [], data: { ...r, tool_call_id: toolCallId } });
      },
    });

    tools.push(submit, taskFinish, delegate, delegateWait);
  }

  // Verify allowlist consistency with session-factory expectations (fake factory must satisfy it).
  const names = tools.map((t) => t.name);
  const expected = role === "commander" ? EXPECTED_COMMANDER_TOOLS : EXPECTED_SPECIALIST_TOOLS;
  const missing = expected.filter((n) => !names.includes(n));
  if (missing.length > 0) throw new Error(`fake tools missing: ${missing.join(",")}`);
  return tools;
}
