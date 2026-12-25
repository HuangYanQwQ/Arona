---
name: delegation-and-specialist-coordination
description: "Commander-only guide to Arona's bounded specialist delegation: when to delegate, available generic roles, how to write a task + contextHint, using arona_delegate / arona_delegate_wait, limiting parallelism, using verifier for independent confirmation, and merging specialist evidence ids. Use when orchestrating a multi-domain or complex task."
---

# Delegation and specialist coordination (commander only)

## What delegation is

- The commander session can call `arona_delegate` and `arona_delegate_wait`. Each call enqueues a job run by a fresh specialist session of a chosen role, with its own isolated context.
- Specialists share the task workspace (files, artifacts) and the supervisor's evidence store with the commander, but **not** conversation history. Anything they need to know must be in the task text/contextHint or in workspace files you point them to.
- Specialists cannot delegate further (delegation depth is fixed at 1), cannot call `arona_submit_flag`, and cannot call `arona_task_finish`. They report findings, evidence ids, and artifacts back to you.
- The supervisor enforces concurrency limits (`ARONA_SPECIALIST_CONCURRENCY`, default 2, max 4, 0 disables delegation), depth, and task budget.

## When to delegate

Good reasons:

- **Parallel independent probes** across domains: e.g., a web target while binary artifact analysis proceeds, or two distinct hypotheses on the same target that don't depend on each other.
- **Deep single-domain focus** where a specialist skill should be loaded and applied intensively (binary analysis of a large ELF, structured web recon, cloud token chain analysis).
- **Independent verification** of a candidate answer by a `verifier` before submission.
- **Breadth search** where you need multiple enumeration results quickly (e.g., several services on a network).

Bad reasons:

- Delegating something you can finish in one or two `arona_bash` calls yourself.
- Delegating an under-specified task ("look at the target and find the bug") — the specialist has no context and will flail.
- Sequential chains of dependent tiny tasks (you spend more overhead writing context than doing the work).
- Re-delegating to escape budget or bypass tool restrictions.
- Delegating the same task to many roles in parallel as a brute-force strategy; it burns model budget and duplicates work.

Rule of thumb: delegate when a self-contained, bounded investigation with a clear deliverable exists; otherwise do the work directly in the commander loop.

## Available specialist roles

Roles are generic capability labels; pick the one whose focus matches the subproblem. You can include skill names in `contextHint` to direct the specialist to load the relevant Arona skill.

| Role | Focus | Typical `contextHint` skills |
|---|---|---|
| `recon` | Broad target discovery: ports, hosts, services, surface inventory, initial HTTP baseline | `multi-stage-pivot-and-tunneling`, `web-recon-and-vuln-scanning` |
| `web` | Web vulnerability discovery and confirmation (parameters, endpoints, templates, manual replay) | `web-recon-and-vuln-scanning`, `web-browser-automation` |
| `binary` | Static/dynamic analysis of provided binaries and artifacts (identification, mitigations, strings, gdb, offsets, exploitability) | `binary-analysis-and-exploitation` |
| `exploit` | Build/test/minimize exploit proof-of-concept or payload against the assigned target | `exploit-development-workflow`, `binary-analysis-and-exploitation` |
| `network` | Multi-stage pivoting, credential reuse verification, tunnels, service enumeration | `multi-stage-pivot-and-tunneling`, `interactive-shells-and-background-jobs` |
| `cloud` | Cloud API/storage/metadata/K8s/IAM surface analysis and permission verification | `cloud-attack-surface` |
| `evasion` | Hypothesis-driven encoding/parsing/filtering tests, rate-limit handling | `evasion-and-payload-encoding` |
| `verifier` | Independent reproduction of a candidate answer from artifacts/tool records; checks evidence chain; reports confirmed/refuted/insufficient | `evidence-and-submission-discipline` |

Choose the role by the *deliverable and method*, not by superficial keywords. For example, a "look at this web app's login logic" may need `web`; "figure out how this binary computes a value" needs `binary`.

## How to write a delegate task

`arona_delegate` input (contract): `{ role, task, contextHint? }`. It returns a job id and status immediately; it does not block.

Write the `task` so a specialist with zero prior conversation can act:

1. **Objective**: one concrete question or deliverable (e.g., "Determine whether parameter X on endpoint Y is injectable and produce a reproducible request/response pair").
2. **Target and scope**: exact URL/host/port/path/file path (workspace-relative) from task metadata; state clearly what is out of scope and that only task-assigned targets may be contacted.
3. **What is already known**: relevant facts + where to find them (`artifacts/recon_notes.md`, specific artifact paths), and what was already ruled out (avoid repeated work).
4. **Suggested method/skills**: reference skill names via `contextHint` (e.g., `"load web-recon-and-vuln-scanning; start with baseline curl and ffuf calibrated on soft-404"`).
5. **Constraints**: time/request budget for this job, no destructive actions, no credential guessing beyond a few manual attempts, must write durable output under `artifacts/` with prefixed names (e.g., `artifacts/binary_*`).
6. **Deliverable format**: return a short summary plus evidence ids (registered via `arona_record_evidence` referencing real tool call ids/artifacts) and artifact paths; if inconclusive, say what was tested and what remains.

Example (placeholders):

```text
role: binary
task: "Analyze artifacts/<binary> (workspace-relative). Deliver: (a) architecture + mitigations, (b) the input handling function and vulnerability class if any, (c) exact crash offset if a stack overwrite exists, (d) artifacts paths and evidence ids for each confirmed item. Write all output under artifacts/bin_*. Do not attempt to exploit any remote service. Known facts: task says this binary runs as a service on <host>:<port>; no prior analysis done."
contextHint: "load binary-analysis-and-exploitation; check tool presence first; save gdb transcripts and strings to artifacts/"
```

```text
role: verifier
task: "Independently verify candidate '<flag-candidate>' against evidence ids <e1>,<e2> and artifacts <path1>,<path2>. Re-run the minimal reproduction from the recorded commands (do not submit anything, do not call arona_submit_flag). Report: confirmed / refuted / insufficient evidence, with the command you ran and its artifact path."
contextHint: "load evidence-and-submission-discipline; judge only from reproducible output; flag any gap between claim and artifact"
```

- Keep each task narrow enough to finish within the specialist's budget. If a subproblem has two stages where stage 2 depends on stage 1's findings, do stage 1 (yourself or via one delegate), inspect the result, then launch the next job.
- Give the specialist exact paths you created; it will not know them otherwise.
- Do not paste secrets or full credentials into task text; point to artifact paths instead.

## Parallelism and waiting

- Keep active specialist jobs at or below the supervisor's concurrency setting (check `arona_task_status` and any rejection responses). If `arona_delegate` is rejected for concurrency or disabled (`specialistConcurrency=0`), do the work yourself or wait for a running job to finish.
- `arona_delegate_wait` waits for a job and returns its status (`queued`/`running`/`done`/`failed`/`cancelled`/`unknown`) and result summary/evidence ids. Pass a bounded timeout; don't block indefinitely. If the job is still running after the wait timeout, do useful work or check status again later.
- Track job ids in your notes (`artifacts/delegation_log.md`): job id, role, objective, status, returned evidence ids.
- Prefer at most 2–3 genuinely independent jobs in flight. More parallelism does not equal more progress when jobs overlap or depend on each other.

## Merging specialist output

- When a specialist returns, verify its claims from the artifacts/evidence it provides before relying on them (especially for load-bearing findings).
- Collect the evidence ids it returns; list them with `arona_list_evidence` to confirm they belong to this challenge and match the claims.
- Add the specialist's evidence ids to your task-level notes and to the chain you will cite in `arona_submit_flag`.
- If the specialist's work is inconclusive or failed, record what was tried (avoid re-delegating the same thing unchanged) and decide the next step: new hypothesis, different role, or do it yourself.
- Preserve specialist artifacts (don't delete); reference them in your rationale/summary.

## Using the verifier role

- Before `arona_submit_flag` for any non-trivial candidate, delegating an independent `verifier` job is the strongest way to make `confirmedByVerifier: true` honest.
- Give the verifier the candidate (or the evidence ids and derived value), the artifact paths, and the recorded reproduction commands; tell it explicitly not to submit and not to read other challenges' data.
- The verifier should: re-run the minimal reproduction from artifacts, confirm the value is derived as claimed (not just present somewhere), look for alternative explanations, and report `confirmed` / `refuted` / `insufficient`.
- If verification refutes or is insufficient, do not submit; fix the evidence chain or continue investigating.
- Note: don't pass a candidate as "here is the answer, confirm it" without the derivation; ask the verifier to independently re-derive and compare.

## Handoff and wrap-up

- Keep `artifacts/delegation_log.md` updated with all jobs and their evidence ids.
- In your task summary, mention which domains were delegated, what came back, and any unresolved items.
- Before `arona_task_finish`, ensure any running specialist jobs are awaited or cancelled (if the tool supports it) and no background tmux processes remain (see `interactive-shells-and-background-jobs`).

## Anti-patterns

- Delegating without target specifics or output paths (specialist has no shared conversation memory).
- Asking a specialist to submit or finish the task (those tools don't exist in its session).
- Launching many overlapping jobs and exceeding concurrency, then retrying blindly.
- Treating a specialist's summary as verified evidence without checking its evidence ids/artifacts.
- Re-delegating the same failed task with no new hypothesis or context.
