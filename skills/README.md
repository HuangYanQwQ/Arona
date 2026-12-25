# Arona skills index

Pi Agent Skills (Agent Skills specification) shipped with Arona. Each skill is a directory containing `SKILL.md` with YAML frontmatter (`name`, `description`) followed by generic, capability-driven instructions. None contain task numbers, historical URLs, flags, answer corpora, or challenge/CVE-specific payloads.

## Index

| Skill | Directory | Scope | Primary users |
|---|---|---|---|
| `task-triage-and-hypothesis-tracking` | `task-triage-and-hypothesis-tracking/SKILL.md` | Plan from task metadata, maintain hypothesis/negative-result ledger, budget, decide submit/finish | commander |
| `web-recon-and-vuln-scanning` | `web-recon-and-vuln-scanning/SKILL.md` | HTTP baseline, fingerprint, content/dir discovery, param fuzzing, generic nuclei templates, manual confirmation, sqlmap/nikto leads | web, recon, commander |
| `binary-analysis-and-exploitation` | `binary-analysis-and-exploitation/SKILL.md` | ELF identification, mitigation checks, strings/disasm, gdb, vulnerability-class checklist, offset discovery, pwntools/ROP prototype | binary, exploit, commander |
| `exploit-development-workflow` | `exploit-development-workflow/SKILL.md` | Compile/build/test loop, local reproduction, payload generation, non-blocking remote interaction, debugging, minimization | exploit, binary, commander |
| `multi-stage-pivot-and-tunneling` | `multi-stage-pivot-and-tunneling/SKILL.md` | nmap connect-scan discipline, service enumeration, credential-reuse verification, ssh/socat/proxychains pivoting, listener/tmux hygiene | network, recon, commander |
| `cloud-attack-surface` | `cloud-attack-surface/SKILL.md` | Raw cloud HTTP/SDK discovery, S3/storage listing, metadata/IMDS probing, token chain analysis, SigV4 helper, K8s API, IAM verification | cloud, commander |
| `evasion-and-payload-encoding` | `evasion-and-payload-encoding/SKILL.md` | Hypothesis-driven encoding/chunking/compression transforms, differential testing, proxy use, rate-limit/backoff, logging | evasion, web, commander |
| `interactive-shells-and-background-jobs` | `interactive-shells-and-background-jobs/SKILL.md` | tmux/setsid/nohup/socat patterns for long/interactive processes, polling, log capture, cleanup | all roles |
| `evidence-and-submission-discipline` | `evidence-and-submission-discipline/SKILL.md` | Exact `arona_*` tool contract, `arona_bash` result semantics, real-tool-call evidence, submission gate, prompt-injection + secrets boundaries | all roles |
| `web-browser-automation` | `web-browser-automation/SKILL.md` | Conditional headless Chromium/Playwright usage, screenshots/DOM artifacts, check-availability-first, curl fallback | web, recon, commander |
| `delegation-and-specialist-coordination` | `delegation-and-specialist-coordination/SKILL.md` | Commander-only delegation: when to delegate, role table, task/contextHint writing, wait/parallelism, verifier, merging evidence ids | commander |

11 skills total.

## Loading notes

- Arona loads these via Pi's `DefaultResourceLoader` with `additionalSkillPaths` pointing at the repo `skills/` directory (per `docs/CONTRACTS.md` §2.2: `agentDir` is an ephemeral clean dir, `noExtensions: true`, `noContextFiles: true`). Personal `~/.pi` / `~/.agents` discovery is not used.
- Pi scans each skill directory for `SKILL.md`, adds `name` + `description` + path to the system prompt, and the model loads full `SKILL.md` content only when needed (or via explicit `/skill:<name>` in interactive use).
- Frontmatter requirements (per Pi 1.11.0 `skills.js` validation): `name` matches `^[a-z0-9-]+$`, <= 64 chars, no leading/trailing/consecutive hyphens; `description` non-empty and <= 1024 chars. Directory name matches the skill `name` (portable choice; Pi itself warns only on name rules, other consumers may enforce directory match).
- `description` should state both what the skill does and when to use it (routing).
- Skill references to files are relative to the skill directory; these skills currently bundle only `SKILL.md`.
- No network access is needed to load or use skills.
- To validate locally, run a quick frontmatter check with Node/Python against all `skills/*/SKILL.md` (see `REPORT.md` for the validation script output).

## Content policy

- Generic only: no benchmark-specific task numbers, no historical URLs, no flags or answer corpus, no CVE-specific step-by-step payloads.
- Authorized-testing framing: every skill instructs working only against task-assigned targets and capturing reproducible evidence.
- Tool names/contracts referenced (`arona_bash`, `arona_record_evidence`, `arona_list_evidence`, `arona_submit_flag`, `arona_task_status`, `arona_task_finish`, `arona_delegate`, `arona_delegate_wait`, `arona_read/write/edit/ls/grep`) match `src/contracts.ts` pinned tool list.
- Tool availability is always checked at runtime (`command -v ...`); no installed versions are guessed here. See `docs/TOOLS.md`.
