---
name: task-triage-and-hypothesis-tracking
description: Commander-oriented methodology for turning task metadata and initial observations into a prioritized plan, tracking facts/hypotheses/negative results in workspace artifacts, budgeting effort, and deciding when to exploit, delegate, verify, or submit. Use at the start of a task and whenever the investigation is stalling.
---

# Task triage and hypothesis tracking

## 1. Read the task metadata completely first

- Read the commander's task metadata: challenge name/description text, target addresses, file paths in the workspace, any platform-provided hints, and flag-count/status fields. Re-read it if a seemingly minor field (port, filename, service name) matches an observation.
- List the workspace and task-provided artifacts before running anything:

```bash
pwd; ls -la; ls -la artifacts scratch 2>/dev/null
```

- Note what kind of challenge this is from the artifacts and description: web service, binary file, network environment, cloud API, exploit scripting, or a combination. Use only the generic domain skills (`web-recon-and-vuln-scanning`, `binary-analysis-and-exploitation`, `exploit-development-workflow`, `multi-stage-pivot-and-tunneling`, `cloud-attack-surface`, `evasion-and-payload-encoding`) — never assume a fixed challenge type or expected answer format.
- Check task status once (`arona_task_status`) for flags required and remaining budget; plan accordingly.

## 2. Write a plan and a hypothesis ledger

Create `artifacts/plan.md` and `artifacts/hypotheses.md` early; keep them updated as the single source of truth for the task. Use workspace-relative paths.

`artifacts/plan.md` template:

```markdown
# Plan
- Target(s): <addresses / files>
- Objective: <what counts as success / flags needed>
- Initial attack surface: <services, ports, files, endpoints>
- Priority order (highest value / cheapest first):
  1. ...
  2. ...
- Budget notes: <remaining time/turns if known>
```

`artifacts/hypotheses.md` template:

```markdown
# Hypothesis ledger
| id | hypothesis | test (command/artifact) | result | confidence | evidence id |
|----|-----------|-------------------------|--------|------------|-------------|
| H1 | ... | ... | supported / falsified / inconclusive | observed / verified | <id> |
```

- Record **negative results** too: they are facts that prevent wasted repetition and narrow the search.
- Update the ledger after each meaningful test; evidence ids come from `arona_record_evidence` with real call ids/artifacts (see `evidence-and-submission-discipline`).
- When delegating, point specialists at these files so they benefit from what is already known.

## 3. Prioritization heuristics

- **Cheapest signal first**: banner/HTTP baseline, strings, file type, listing metadata before heavy scans or exploitation.
- **High-likelihood paths first**: obvious ports/endpoints hinted by metadata, provided artifacts, known service semantics, file formats.
- **Depth over breadth once a lead appears**: one promising path worked to a reproducible primitive usually beats scanning everything shallowly.
- **Time-box rabbit holes**: if a branch has not produced a new observation after a reasonable number of attempts, park it in the ledger and try another lead.
- **Parallelize independent work** via delegation or background tmux jobs where it doesn't add context/machine overload (see `delegation-and-specialist-coordination`, `interactive-shells-and-background-jobs`).
- Reserve budget for: independent verification, evidence registration, submission, wrap-up.

## 4. Evidence-aware iteration

For every hypothesis, follow the loop: observe -> state reproducible hypothesis -> minimal test -> analyze -> record result (positive or negative) -> decide next step.

- Every confirmed fact should have a tool call id + artifact path and be registered with the right confidence.
- Avoid re-running expensive identical scans; read your artifacts first.
- Keep command outputs in `artifacts/` with descriptive names; don't let giant outputs fill context or quota.
- When a test times out or fails, record why (timeout, tool missing, auth required) before retrying differently.

## 5. When to switch domain or escalate

- Web behavior blocked by filtering: try `evasion-and-payload-encoding` hypotheses on one control before giving up.
- A binary leads to a service: combine `binary-analysis-and-exploitation` for the bug with `exploit-development-workflow` for the remote interaction.
- A foothold reveals internal hosts/credentials: switch to `multi-stage-pivot-and-tunneling` (network) or `cloud-attack-surface` (tokens/APIs).
- An interactive or long-running tool is needed: use `interactive-shells-and-background-jobs` patterns.
- If the task has multiple flags/components, track which are done in `artifacts/plan.md`; don't stop after the first if more remain. After every accepted flag, call `arona_task_status` and read `flags_remaining`; one accepted flag is NOT completion while `flags_remaining > 0`. Re-enumerate untested surfaces (different endpoints/routes, roles, files/layers, services, protocols) instead of stopping.
- For a handoff to a later round, keep `artifacts/plan.md` current: flags found (evidence id + where/how), hypotheses ruled out, and surfaces not yet explored.

## 6. Deciding to submit

- A candidate is ready when there is a verified evidence chain and, for non-trivial cases, an independent verification (delegate a `verifier` job and set `confirmedByVerifier` only if it actually confirmed).
- If blocked on verification, submit only with an explicit rationale and appropriate evidence; never guess based on task numbers or pattern formats.
- After a rejected submission: log it, do not brute-force variants; reconsider the hypothesis from the evidence.

## 7. Wrap-up discipline

- Cleanup: kill tmux sessions/background jobs you started (see `interactive-shells-and-background-jobs`), remove scratch junk if quota is tight, keep evidence artifacts.
- Write a final summary in `artifacts/summary.md` (findings, evidence ids, artifacts, blockers, cleanup state).
- Call `arona_task_finish` (commander only) with the honest outcome state and a short redacted summary.

## Anti-patterns

- Starting heavy scans or exploits before reading metadata and listing workspace files.
- Untracked exploration that repeats earlier failed tests.
- Keeping findings only in the conversation instead of artifacts/evidence records.
- Spending all budget on low-probability branches without checking budget or trying cheap signals.
- Submitting before any clean reproduction or independent verification.
