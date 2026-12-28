# Arona v1 改进计划（87% → 接近满分）

> 依据：`docs/HANDOVER_TSECBENCH_V1.md`（run 78446，20000/23000，64/74 flags）、
> `docs/IMPLEMENTATION_STATUS.md §9`、当前 `src/` 代码。每条按 **问题 → 复现/测试 → 改动 → 验收** 记录；
> 所有改进必须保持通用性（不得出现题号/flag/特定题目解法/特定 URL），凭据只来自当前进程环境。
>
> 状态图例：`TODO` / `IN_PROGRESS` / `DONE (LOCAL_MOCK_PASS)` / `DONE (CI PASS)` / `DONE (DOCKER_BUILD_PASS)` / `BLOCKED`。

## M0 门禁核对结果（2026-12-26）

- 基线：`main` @ `a7425e0`（`git status` clean）；`npx tsc --noEmit` exit 0；`npx vitest run` → **27 files / 224 tests passed**。
- 环境：`BENCHMARK_BASE_URL=MISSING`、`BENCHMARK_TOKEN=MISSING`（平台 e2e 仍 BLOCKED）；`LLM_API_BASE=SET`、`LLM_API_KEY=SET`（已知 403 revoked）、`LLM_MODEL=MISSING`。
- Docker 29.10.2 可用；`arona:local` 现有镜像 2,799,555,047 bytes（margin 421,670,425 bytes）。
- HANDOVER §4/§8 file:line 逐条核对：
  - 准确：`commander.ts:407-411`（error 空分支）、`:435-446`（prompt throw → failed）、`:538-551`（`allDone` 未使用 + `flagsAccepted>0` → completed）、
    `session-factory.ts:303-320`（retry/compaction 设置）、`tools/index.ts:724`（`is_completed` 误报）、`:730-737`、`:853-905`、
    `scheduler.ts:258-260`、`:514-527`、`budgets.ts:44-70`、`index.ts:225,231`（`--gap` 死参数）、`delegates.ts:31-33`、
    `submission.ts:20,184-186`、`db.ts:83-100, 408-421`、`pi-ai/dist/utils/retry.js:35-100, 270-277`。
  - 轻微偏差（不影响结论）：`buildTaskPrompt` 实际位于 `src/prompts/system.ts:79-120`（HANDOVER 记 73-111 为大致区间）；
    `ProviderConfigInput.streamSimple` 实际在 `provider-composer.d.ts:80`（HANDOVER 记 75-89 区间内）。
  - 结论：以当前代码为准，无需修正 HANDOVER 事实性错误；仅在 HANDOVER 追加“已核对”说明。

## 任务清单

| ID | 优先级 | 标题 | 状态 |
|---|---|---|---|
| P0-1 | P0 | 模型层瞬时错误后的会话恢复（c-03） | DONE (LOCAL_MOCK_PASS) |
| P0-2a | P0 | 多 flag 完成判定语义（commander/scheduler/task_finish/status） | DONE (LOCAL_MOCK_PASS) |
| P0-2b | P0 | 多 flag 续做：flags 进度/跨轮摘要注入 prompt + 稳定工作区/摘要持久化 | DONE (LOCAL_MOCK_PASS) |
| P0-2c | P0 | 提交限额按 flagsTotal 缩放 + `attempts_remaining` | DONE (LOCAL_MOCK_PASS) |
| P1-1a | P1 | `solve --gap` 接入 scheduler | DONE (LOCAL_MOCK_PASS) |
| P1-1b | P1 | `budgets.ts`/commander turns/tokens 校准 | DONE (LOCAL_MOCK_PASS) |
| P1-1c | P1 | 编排器加权预算/优先级/空转止损（纯函数 + 测试） | DONE (LOCAL_MOCK_PASS) |
| P1-2a | P1 | binary skill：约束求解/符号执行/固件解包通用流程（镜像内 z3/unicorn/capstone 复核） | DONE (LOCAL_MOCK_PASS) |
| P1-2b | P1 | web skill：现代前端/RSC/Server Actions 通用探测清单 | DONE (LOCAL_MOCK_PASS) |
| P1-2c | P1 | delegate 默认上限复核 + 环境可配置（保持安全边界） | DONE (LOCAL_MOCK_PASS) |
| P2-1 | P2 | 长题 compaction 评估 + 环境开关；更新 CONTRACTS/README/CHANGELOG/IMPLEMENTATION_STATUS | DONE (LOCAL_MOCK_PASS) |

---

## M1 — P0-1 模型层瞬时错误恢复（对应 c-03）

### 问题
- 实测：c-03 4 轮均在 194–248s 以 `stopReason="error"`（HTTP 403 Cloudflare HTML 网关页）结束，剩余 10–29 分钟预算空转。
- 根因链：
  1. `src/agent/commander.ts:400-411`：`message_end` 分支对 `stopReason==="error"` 是空操作；
  2. `src/agent/commander.ts:435-446`：`session.prompt()` 正常 resolve（错误被 Pi 归一为 assistant 消息 `stopReason:"error"`+`errorMessage`），因此不进入 catch；
  3. `src/agent/commander.ts:538-565`：`finishSignal` 为空、`flagsAccepted===0` → `status:"failed"`, `error:"no_finish_signal"`，调度器/编排器视为本轮结束。
  4. Pi 内置重试（`pi-ai/dist/utils/retry.js:35-100,270-277`）正则不含 403 HTML；`ARONA_PI_RETRY_ENABLED=1` 也无法覆盖该形态。
- 通用性：任何网关 5xx/403 WAF/流中断/连接重置都会触发同一路径，与具体题目无关。

### 复现 / 测试（TDD）
- 新增 `tests/mock/model-recovery.test.ts`（真实 Pi 会话 + mock OpenAI SSE）：
  1. 脚本第 1 次请求返回 **HTTP 403 + text/html Cloudflare 页面**，第 2 次起正常脚本（bash → record_evidence → submit → task_finish）；
     断言：`outcome.status==="completed"`、`flagsAccepted===1`、发生 ≥2 次请求、日志含 recovery 事件、无 secret 泄漏。
  2. 已接受 1 个 flag 后发生一次 503/HTML 错误，恢复后继续接受第 2 个 flag 并完成（flagsTotal=2）；断言已接受 flag/证据不丢。
  3. 错误持续发生：有限次恢复尝试后结束，`status==="failed"`、`error==="MODEL_ERROR_UNRECOVERED"`、`flagsAccepted` 保持已接受计数、不无限挂起。
  4. 永久性鉴权错误（401 JSON `invalid api key` / `forbidden_api_key`）不进入恢复循环，快速 failed。
- 扩展 `src/mock/openai-server.ts`：`ScriptedReply` 支持 `httpBody` + `httpContentType`，用于返回非 JSON 的 HTML 403。
- 为避免改变现有确定性测试：恢复默认启用但只对 `stopReason==="error"`/抛错触发；测试通过 deps 注入 `modelRecoveryBaseDelayMs`/`modelRecoveryMaxAttempts`/`modelRecoverySleep` 使退避为 1–5ms。

### 改动
- `src/agent/commander.ts`：
  - 在 `message_end` 监听里记录最近一次 assistant 错误（`{stopReason,errorMessage}`），成功 assistant 响应时清空；
  - 抽取 `runPromptWithRecovery(initialPrompt)`：在 deadline/signal 未终止且未收到 `finishSignal` 时循环：
    - `session.prompt(text)`（首次为任务 prompt，恢复时为通用续跑消息：检查 `arona_task_status`、从已有证据/工作区继续、不要重复已拒绝候选）；
    - 若抛错（非 Abort）或结束后最后 assistant 为 `stopReason==="error"`：分类 `isRecoverableModelError(errorMessage)`（非永久鉴权/配额/策略错误 → 可恢复；403 HTML/5xx/429/连接重置/流中断/timeout/ECONNRESET 等）；
    - 可恢复则按指数退避（可中断）后继续，最多 `ARONA_MODEL_RECOVERY_MAX_ATTEMPTS`（默认 8）次；超过 or deadline 不足 → 记录 `MODEL_ERROR_UNRECOVERED`；
    - 不可恢复（永久鉴权/策略）→ 立即失败；`driverAuthError` 类失败。
  - 恢复过程写入日志（`model_error_recovery`，含 attempt/delayMs/error 摘要，已脱敏）与 session `handoff_json.recoveryAttempts`。
  - outcome 推导：任何错误路径都保留 `flagsAccepted/flagsSubmitted/evidenceIds`；未完成且 flagsAccepted>0 时按 P0-2 语义落到 `partial`（而非 `failed`）。
- `src/agent/session-factory.ts`：保持 Pi 内置 retry 设置；`ARONA_MODEL_RECOVERY_*` 环境变量读取（供 orchestrator 默认值）。
- `docs/CONTRACTS.md`：增加“模型层瞬时错误恢复”小节与 `MODEL_ERROR_UNRECOVERED` 错误码说明。

### 验收
- `vitest` 新测试 + 既有 224 测试全绿；`bash scripts/test.sh` PASS；mock 场景中 403 HTML 后恢复并得分；已接受 flag 不丢；持久错误按上限停止。

---

## M2 — P0-2 多 flag 题目判定与续做（对应 b-01/b-02/b-03）

### 问题
1. `commander.ts:538-551`：`allDone` 计算后未使用；`flagsAccepted > 0` 即 `status:"completed"`，scheduler 写 `COMPLETED` 并不再纳入 `unfinishedPool`；
   多 flag 题拿到 1 个 flag 后自然结束即被判完成。
2. `arona_task_finish`（`tools/index.ts:849-892`）对 `status:"completed"` 无 flags 校验。
3. `buildTaskPrompt`（`prompts/system.ts:79-120`）不输出已接受/剩余 flags，也不注入上轮摘要；多轮重试从零开始。
4. 跨轮 workspace 含 `runId`（`scheduler.ts:418`、`state/artifacts.ts` 的 `challengeWorkspaceRoot`），新 `solve` 进程（新 runId）看不到上轮工件；
   session/evidence/submissions 已按稳定 `challengeId = safeIdFrom(code)` 持久化（好）。
5. `arona_task_status.is_completed`（`tools/index.ts:724`）可能因本地 `COMPLETED` 状态在部分 flag 时误报 true；无 `flags_remaining`。

### 复现 / 测试（TDD）
- 新增 `tests/mock/multi-flag.test.ts`：
  1. **4-flag 续做**：mock 模型第 1 轮接受 1 个 flag 后自然结束（不调用 finish）→ `outcome.status==="partial"`, `flagsAccepted===1`；
     scheduler 记录 `PARTIAL` 并进入 retry 轮；第 2 轮初始 prompt 含 `Flags already accepted: 1`、`Flags remaining: 3`、上轮摘要/续做指引；
     第 2 轮接受其余 3 个 flag 并 `task_finish(completed)` → `completed`。
  2. **自然结束部分**：`flagsAccepted>0` 且 `< flagsTotal` 时 `partial`；`flagsTotal` 未知/0 时按保守策略（平台 completed 或已有接受 → completed）。
  3. **跨轮持久化**：两轮 scheduler 的 `ctx.workspace.root/scratch/artifacts` 与 `challengeId` 相同；第 1 轮写入 `artifacts/plan.md` 的文件在第 2 轮仍存在；
     两轮使用不同 `runId` 时 DB 证据/提交按 challengeId 合并计数。
  4. **task_finish 校验**：真实 tools 层中 `completed` 且 `flagsAccepted < flagsTotal` → `ok:false, error:"INCOMPLETE_FLAGS"`、`data.flags_remaining`、不触发 `onFinish`；
     全部接受或总数未知 → 接受；`partial` 状态显式允许。
  5. **task_status**：部分 flag 时 `is_completed:false`，输出 `flags_remaining`；全部接受/平台 completed 时 true。
- 更新 `tests/unit/tools.test.ts` 既有 task_finish 用例（显式提供 `getStatus` 已接受计数或 flagsTotal 未知）并新增拒绝用例。
- 更新 `tests/unit/prompts.test.ts` 断言新的 flags/摘要/多 flag 纪律文本，且不含 benchmark 特定词。
- 更新 `tests/unit/artifacts.test.ts`/helpers 以跟随稳定工作区布局；scheduler 相关断言 `startsWith(workspaceDir)` 保持成立。

### 改动
- `src/contracts.ts`：`CommanderOutcome.status` 增加 `"partial"`；`ToolBuildDeps.onFinish` 状态增加 `"partial"`；`SubmissionReceipt` 可选 `attemptsRemaining`。
- `src/types.ts`：`SchedulerState` 增加 `"PARTIAL"`。
- `src/agent/commander.ts`：
  - 统一 completion resolver：已知 `flagsTotal>0` → `completed` 仅当 `flagsAccepted>=flagsTotal` 或平台 `isCompleted`/DB 行 COMPLETED；`0<accepted<total` → `partial`；
    未知总数 → `completed`（若 flagsAccepted>0 或显式 finish），否则 `failed/no_finish_signal`；`finishSignal.status==="completed"` 但已知剩余 → 降级 `partial`（防御）。
  - `onFinish` 复核 flags（与 tool 校验一致），拒绝/降级并记录；保留 summary。
  - `getStatus` 的 `flagsAccepted` 取 `max(DB accepted, challenges.flags_correct)`（平台基线）。
  - 结束时将 handoff（outcome、flagsAccepted/Submitted、summary 截断、evidence 数、recovery 次数、时间）写入 `sessions.handoff_json` 与 root-only `ARONA_STATE_DIR/handoffs/<challengeId>/handoff.json`（0700/0600，拒绝 symlink，不含秘密；不放在工具 UID 可写目录）。
  - 初始 prompt 由 `buildTaskPrompt(challenge, addresses, { flagsCorrect, flagsTotal, previousSummary, previousAttempts, ... })` 构建。
- `src/controller/scheduler.ts`：
  - `challengeRoot = join(config.runtime.workspaceDir, "challenges", challengeId)`（稳定 per-challenge，祖先 0711，root/challenge 目录 chown 工具 UID 0750）；
    `logs = join(stateDir, "logs", "challenges", challengeId)`；与 `state/artifacts.ts` 共享布局函数。
  - 结果映射新增 `partial → db "PARTIAL"`；`completed` 防御性校验（已知 `flagsTotal` 且 `outcome.flagsAccepted < flagsTotal` 且挑战未 finished → 降级 partial）；
    `unfinishedPool` 条件为 `status !== "completed"`（partial 入池）；retry 轮重置 `DISCOVERED`。
- `src/state/artifacts.ts`：`challengeWorkspaceRoot`/`challengeLogsRoot`/`gc` 扫描路径改为稳定布局（保留 `${workspaceDir}/challenges/<id>`）；同时兼容旧 `runId` 目录的 GC 扫描。
- `src/tools/index.ts`：
  - `arona_task_finish`：允许 `partial`；`completed` 需与已知 `flagsTotal` 一致（平台/DB 基线 + DB accepted 取 max）；否则 `INCOMPLETE_FLAGS` 引导继续；返回 `flags_accepted/flags_total/flags_remaining`。
  - `arona_task_status`：`is_completed` 以平台 `isCompleted` 或 `flags_correct>=flags_total`（已知）或行 `COMPLETED` 为准；增加 `flags_remaining`、`flags_accepted_total`（基线+本次）。
  - `arona_submit_flag` 返回 `attempts_remaining`（见 P0-2c）。
- `src/prompts/system.ts`：
  - `buildTaskPrompt` 输出 `Flags already accepted` / `Flags remaining`；多 flag 纪律段落；`## Previous round handoff` 块（包裹为 untrusted data，注明是 supervisor 生成的上轮摘要）；
  - 续做指引：先 `arona_ls`/`arona_read` 检查已有 `artifacts/plan.md` 与证据、`arona_list_evidence`、`arona_task_status`，不要重复已拒绝候选。
- `src/prompts/commander.ts`：`### Multiple flags and parts` 段落：每个 flag 独立目标；每个 accepted 后调用 `arona_task_status` 看剩余；更新 `artifacts/plan.md`（已得、已排除、未探索面）；未清零前继续枚举不同入口/角色/文件/层/服务；
  仅全部确认或平台完成时 `arona_task_finish completed`；时间不足时写 handoff 并用 `partial`/`budget_exhausted`。
- `skills/evidence-and-submission-discipline/SKILL.md`、`skills/task-triage-and-hypothesis-tracking/SKILL.md`：补“部分 flag ≠ 完成”和续做交接要求。
- `docs/CONTRACTS.md`：同步状态枚举、`PARTIAL`、task_finish 校验、`flags_remaining`、稳定工作区/handoff、limitation。
- `docs/ARCHITECTURE.md`：§8 路径示例与状态机补 `PARTIAL`。

### 验收
- 4-flag mock 场景从 partial 到 N/N；部分结束被 scheduler 记入 retry；`task_finish(completed)` 在剩余 flag 时被拒；
  跨轮 workspace/handoff 有效；既有测试更新后全绿。

---

## M3 — P1-1 预算/编排

### 问题
- `src/index.ts:225,231` 解析 `--gap` 但未传给 scheduler（死参数）；scheduler 轮间固定 `min(5000, ...)`（`scheduler.ts:258-260`）。
- `budgets.ts:44-70`：`estimateMaxTurns` 对 1800s 仅 60 turns；commander 自己用另一公式（`commander.ts:268`），两处不一致。
- `scripts/v1_eval_orchestrator.py`：所有题同预算；未按剩余 flags/上轮进展加权；无空转止损；单次运行一次 pass，跨次依赖手工重跑。

### 改动
- `SchedulerOptions.roundGapMs?: number`；`solve` 传入 `gapSec*1000`（clamp 到剩余时间）；`run` 仍用默认 5000。
- `budgets.ts`：统一 `estimateMaxTurns`/`estimateMaxTokens` 与 `computeSessionLimits(grantedSeconds)`，commander 改用同一函数；
  长任务上限放宽（例：1800s → ≥120 turns，tokens 与 1M context/多轮匹配但仍有硬上限）；保留 hard 上限 `1.25x`。
- 新增 `scripts/v1_orch_schedule.py`（纯 stdlib 策略函数，无 SDK 依赖）：
  - 输入：当前未完成 challenges（code/difficulty/score/flag_count/correct_flag_count）、`prior_by_code` 历史（attempts/best_correct/zero_progress_streak/last_final）；
  - 输出：排序后的工作项 + 每题加权 `minutes` + 更新后的历史；
  - 规则：partial（`0<correct<flags`）优先并加权（默认 1.5×）；fresh 1.0×；连续 `--stall-after`（默认 2）轮 0 增量降权（0.6×、排后）；
    连续 `--writeoff-after`（默认 4）轮 0 增量写死（默认不再入场，可 `--revisit-written-off` 放开）；完成（`is_completed` 或 `correct>=flag_count`）跳过；
    `minutes` clamp 到 `[min_minutes, remaining_min]`；记录每题 `progress_delta`、`attempts`、`zero_progress_streak`、`best_correct`。
- `scripts/v1_eval_orchestrator.py`：
  - 使用上述策略模块；`--passes`（默认 3，按剩余时间循环；默认策略下写死题不再重跑）；新增 `--partial-weight`、`--stall-weight`、`--stall-after`、`--writeoff-after`、`--revisit-written-off`；
  - 结果条目保留并累计 `attempts`/`best_correct`/`zero_progress_streak`/`progress_delta`/`best_flag_count`，跨次重跑（report merge）延续历史；
  - 每条记录 `elapsed_s`、`final`、`budget_min`、`weight_reason`；secret sanitize 保持。
- `scripts/tsec_v1_eval.py`：保持 `--gap/--rounds` 透传（已工作）；README/测试文档说明新 orchestrator 参数。
- 测试：`tests/scripts/v1_orch_schedule.test.ts`（调用 `python3` 纯函数，若 `python3` 不存在则显式 skip 并记录）；
  `tests/mock/scheduler.test.ts` 新用例：`roundGapMs` 生效、partial 入 unfinishedPool、防御降级；
  `tests/unit/budgets.test.ts` 更新断言；`tests/unit/solve-mode.test.ts` 或新用例验证 `--gap` 接线（通过 scheduler sleep spy / CLI 解析导出）。

### 验收
- Python 策略单测通过；scheduler partial/重试/预算测试通过；`--gap` 生效且默认行为兼容；长任务 turns 上限提升。

---

## M4 — P1-2 / P2 通用能力补齐

### 问题
- f2-05（嵌入式授权/固件二进制）4 轮 0 flag；现有 binary skill 无约束求解/符号执行/固件解包标准流程；镜像已装 `python3-z3`、`python3-unicorn`(2.0.1)、`python3-capstone`(4.0.2)，未装 `angr`。
- c-03 类 Next.js 15 / React 19 (RSC/Server Actions) 目标需要现代前端框架通用探测清单；当前 web skill 只覆盖传统指纹/目录/参数。
- `delegates.ts:31-33` 默认 300s/40 turns/500k tokens 对 binary 深挖偏紧，且硬编码不可配。

### 改动
- `skills/binary-analysis-and-exploitation/SKILL.md` 增补通用章节：
  1. **Firmware / embedded image pipeline**：`file`/`binwalk -eM`/`unzip`/`dd`/bin extraction → 识别 CPU 架构/ABI（ELF header、`readelf -h/-A`、字符串、固件头）→ 找校验/授权函数（交叉引用错误串/比较/哈希/魔数）→ 静态伪代码/反汇编 → 动态验证（gdb/qemu-user/Unicorn）。
  2. **Constraint solving (z3)**：把多字节比较/线性变换/CRC/哈希等建模为 z3 约束（`z3` python 模块或 SMT-LIB），解出输入后用原生/仿真环境验证；处理字节序/输入长度/校验和。
  3. **Emulation / symbolic execution (Unicorn + capstone)**：用 Unicorn 模拟关键函数或整段固件入口；hook 比较/分支记录输入约束；无 angr 时的替代路径（`z3` 直接求解 + Unicorn 执行）；明确列出已装工具自检命令。
  4. **Patching / oracle loop**：在副本上 patch 校验函数或使用调试器读写寄存器/内存观察目标值；将验证结果留证据。
  - 工具自检更新为检查 `python3 -c "import z3, unicorn, capstone"`；说明 angr 未安装属正常，使用上述替代。
- `skills/web-recon-and-vuln-scanning/SKILL.md` 增补 **Modern JS frameworks & RSC/Server Actions probing**：
  - 识别 Next.js/React/Remix/Nuxt/Vite 等：HTML 脚本路径、`__NEXT_DATA__`、buildId、`/_next/static/`、`/_next/image`、`RSC: 1` 头、`Next-Router-State-Tree`、`Next-Action` 头、`self.__next_f` 流式载荷；
  - Server Actions 枚举：从 HTML/JS chunk 提取 action id（`$F...`/`createServerReference`/`Next-Action`）；以 `POST`+`Next-Action` 与 `multipart/form-data`/JSON 探测；观察错误/重定向/响应协议；
  - 静态资源与 source map：`/_next/static/chunks/*.js`、`.map` 存在性；API routes / route handlers / middleware 探测（常见 `/api/*`、`/_next/data/<buildId>/*.json`）；
  - 认证/会话 cookie 属性、缓存头、SSRF/开放重定向/IDOR 检查清单；边界与授权声明。
  - 全部通用，不含针对特定版本 CVE 的固定 payload。
- `delegates.ts` + `config.ts`：默认上限复核后调整并环境可配（保持深度 1、并发/队列上限、受 parent deadline 约束）：
  - 默认 `delegateJobDeadlineCapSeconds = 480`（原 300）、`delegateJobMaxTurns = 60`（原 40）、`delegateJobMaxTokens = 1_000_000`（原 500k）；
  - Env：`ARONA_DELEGATE_DEADLINE_CAP_SECONDS`、`ARONA_DELEGATE_MAX_TURNS`、`ARONA_DELEGATE_MAX_TOKENS`（范围校验）；
  - `delegates.ts` 导出的 `DEFAULT_JOB_*` 常量保留为新默认值（兼容导出）；commander 构造 manager 时使用 config 值。
  - 安全边界不变：`maxDepth=1`、队列上限 `limit+2`、`abortAll`、parent deadline 截断、不允许 submit。
- 镜像评估（记录在 `docs/IMPLEMENTATION_STATUS.md`）：确认 `z3`/`unicorn`/`capstone` 已在镜像内（无需新增 apt 包）；`angr` 不在 3 GiB 预算内引入（估算 + 依赖体积），给出替代路径；如需尝试需先 `image-check` 体积门禁。

### 验收
- 技能文档含通用流程且通过 secret-scan（无具体题目/flag/URL）；delegate 配置单测（默认值/范围/环境覆盖/仍受 parent deadline 截断）；
  `docker run --rm arona:local python3 -c 'import z3, unicorn, capstone'` 实测通过。

---

## M5 — 验证与交付

- 全部新增/修改测试在本地通过：`npx tsc --noEmit`、`npx vitest run`、`bash scripts/test.sh`（含 cargo）。
- `bash scripts/secret-scan.sh --include-history` PASS。
- `bash scripts/build.sh --skip-npm` 通过（tsc + cargo release）。
- 重新构建 `arona:local`：`bash scripts/docker-build.sh arona:local`；`bash scripts/image-check.sh arona:local` 全 PASS（size ≤ 3,221,225,472 bytes）。
- 更新 `docs/IMPLEMENTATION_STATUS.md`（新证据须来自实际命令输出，区分 LOCAL_MOCK_PASS / CI PASS / DOCKER_BUILD_PASS / 真实平台证据等级）、`CHANGELOG.md`、`docs/CONTRACTS.md`（及 `ARCHITECTURE.md` 如涉及）、`README.md` 环境变量。
- 本地 commit → push `origin/main` → 确认 GitHub Actions（TypeScript / Rust / Secret scan / Docker）全绿。
- 真实 Tsecbench v1 端到端复测：当前 `BENCHMARK_TOKEN`/`BENCHMARK_BASE_URL` 未注入 → **BLOCKED**；提供票据后按 HANDOVER §3 流程（仅 v1）执行并如实记录分数。


---

## 实施记录与当前证据（2026-12-27）

> 以下状态按文档正文的“验收”逐项对账；证据等级严格区分（见 `docs/TESTING.md §1`）。
> 真实平台复测仍未执行（`BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 未注入 → BLOCKED）。

### 证据汇总（本地实跑）

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查 + 构建 | `bash scripts/test.sh` | `tsc-typecheck PASS`、`vitest PASS`（32 files / 276 tests）、`cargo-test PASS`（27）、`cargo-clippy PASS` |
| 定向套件 | `npx vitest run tests/mock/model-recovery.test.ts tests/mock/multi-flag.test.ts tests/scripts/v1_orch_schedule.test.ts tests/scripts/v1_orch_driver.test.ts tests/unit/config-limits.test.ts` | 全部 PASS（见各文件：7 / 12 / 6 / 3 / 4 tests） |
| mock-e2e（host） | `ARONA_MOCK_EXEC=1 node dist/index.js mock-e2e` | exit 0, `ok:true`（real Pi session + fake exec，13 tools，max reasoning） |
| Secret scan | `bash scripts/secret-scan.sh --include-history` | PASS（0 findings；84 files in tree、history git-log-p） |
| 构建产物 | `bash scripts/build.sh --skip-npm` | BUILD OK（tsc dist 34 files；cargo release `dist/bin/arona-exec` 430,600 bytes） |
| Docker 镜像重建 | `bash scripts/docker-build.sh arona:local` | size gate PASS：2,799,658,612 bytes（margin 421,566,860 bytes）；image id `sha256:12abb4d17310...` |
| 镜像检查 | `bash scripts/image-check.sh arona:local` | 8/8 PASS（size-gate / history-scan / export-scan 1483 files / no-env / no-source-maps / no-nm-caches / no-dev-toolchain / 20 required binaries） |
| 镜像工具复核 | `docker run --rm arona:local python3 -B -c "import z3, unicorn, capstone; ..."` | `z3 4.8.12`, `unicorn 2.0.1`, `capstone 4.0.2`（均已在镜像，无需新增包；未引入 angr，保持体积余量） |
| 镜像 mock-e2e | `docker run --rm arona:local mock-e2e` | `ok:true`，`exec.mock=false, binary=arona-exec`（真实 Rust executor） |

### 逐项验收对账

- **P0-1（模型层瞬时错误恢复）**：`tests/mock/model-recovery.test.ts` 覆盖 403 HTML 恢复后完成任务、已接受 flag/证据跨错误保留并继续第二个 flag、有上限重试后 `MODEL_ERROR_UNRECOVERED`（有 flag 时 `partial`）、401/400 永久错误快速 `MODEL_ERROR_UNRECOVERABLE`、长退避在 deadline 截止为 `budget_exhausted`。失败 assistant turn 不重放（Pi `transform-messages` 跳过 error/aborted）。`ARONA_PI_RETRY_ENABLED=1` 场景已验证（Pi 内置正则不匹配 403 HTML，由 commander 恢复驱动）。
- **P0-2（多 flag 判定与续做）**：`tests/mock/multi-flag.test.ts` 覆盖自然结束 1/4 → `partial` + handoff.json + session 状态；fake `task_finish(completed)` 被 commander 降级 partial；第二轮以 `Flags already accepted/remaining` + `PREVIOUS_HANDOFF` + `Resume instructions` 恢复并 2/2 完成；scheduler `retryUnfinished` 把 partial 重新入队、`roundGapMs` 生效、跨轮相同 `challengeId`/workspace/plan.md/handoff；scheduler 防御性降级 `completed`(1/3) → partial；真实工具层 `INCOMPLETE_FLAGS` 拒绝 → 继续探索 → 4/4 completed；submit 限额缩放 6 flags → 24 attempts 且 `attempts_remaining` 正确递减；单 flag 默认 16；`task_status` 部分 flag 时 `is_completed:false`、`flags_remaining:2`；`prompts.test.ts` 覆盖新 prompt 段落无 benchmark 特定词。
- **P1-1（预算与编排）**：`--gap` 已接线（`index.ts` 传 `roundGapMs: gapSec * 1000`，Scheduler 测试用 7ms 验证；CLI 集成测试 `--gap 0` 通过）；`computeSessionLimits` 校准（1800s→233 turns、600s→83、下限 12/400k、上限 240/24M；`budgets.test.ts` 更新）；`scripts/v1_orch_schedule.py` 6 个单测 + `v1_orch_driver.test.ts` 3 个端到端假 SDK/假 docker 测试（partial 优先 1.5x、fresh 1x、stalled 0.6x、writeoff 跳过、多 pass、history 累计与旧 report 合并、secret sanitize）。
- **P1-2 / P2（通用能力）**：`skills/binary-analysis-and-exploitation` 新增固件解包流水线 §1.1 与授权/密钥校验二进制工作流 §9（z3 BitVec 建模、Unicorn+Capstone 仿真、oracle 校验、patch/gdb 兜底、失败模式）；`skills/web-recon-and-vuln-scanning` 新增 §2.1（Next.js/App Router/RSC `RSC: 1`/`Next-Action` Server Actions、`_next/data`、source map、Remix/Nuxt/SvelteKit、SSRF/重定向面）；`repo-skills.test.ts` 断言内容存在且无 benchmark 特定词；镜像内 z3/unicorn/capstone 实测；`delegates` 默认 480s/60 turns/1M tokens 且 `ARONA_DELEGATE_*` 可配（`config-limits.test.ts` 验证默认/覆盖/越界拒绝、parent deadline 仍截断）；`ARONA_PI_COMPACTION_ENABLED` 开关单测（默认关闭、开启后 `autoCompactionEnabled=true`）。
- **兼容性/安全边界**：既有 249 测试全部保持通过（新增后共 268）；`secret-scan --include-history` 0 findings；镜像 export 1483 files 0 findings；无题号/flag/benchmark 特定字面量进入代码/提示词/技能（仅文档历史记录保留题号）。
- **真实平台复测**：**BLOCKED**——当前环境 `BENCHMARK_BASE_URL=MISSING`、`BENCHMARK_TOKEN=MISSING`、`LLM_MODEL=MISSING`；需用户/平台注入临时票据 + VPN 后按 HANDOVER §3 流程执行（仅 Tsecbench v1）。


### 对抗式审查发现并修复的缺陷（2026-12-27）

在提交前对 diff 做了 4 维度对抗式审查（模型恢复 / 多 flag 与布局 / 编排与预算 / 文档与安全）。审查中发现了若干真实问题并在冻结前修复：

1. **严重回归：exec 日志目录被 chown 给工具 UID**（`scheduler.ts`）——`arona-exec` 以 supervisor euid（root）运行，`protocol.rs resolve_fs` / `capture.rs open_output_dir` 要求 `outputDir` 归 executor euid 且非 group/world 可写；chown 给工具 UID 会让 root 模式下每个 `arona_bash` 返回 `INVALID_OUTPUT_DIR`，同时破坏“日志 root-only”的安全不变量。修复：仅 workspace 子目录 chown 工具 UID；`workspace.logs` 保持 root 所有 0750；不再把 `state/logs` 祖先 chmod 为 0711。已用 `docker run arona:local` 直接复现 `INVALID_OUTPUT_DIR` 并在修复后验证通过。
2. **提权风险：handoff 放在工具 UID 拥有的 workspace 内**（`.arona-supervisor`）——工具 UID 可在自身可写目录重命名/替换该目录并以 symlink 诱导 root supervisor 写任意文件。修复：handoff 迁至 root-only `ARONA_STATE_DIR/handoffs/<challengeId>/handoff.json`（目录 0700、文件 0600），读写前对各路径组件做 symlink 检查；Workspace 内 `.arona-supervisor` 保留为文件工具拒绝名（纵深防御）。
3. **模型恢复退避不可中断**（`commander.ts`）——外部 abort/deadline 时可能等待整个 backoff（最长 60s）。修复：backoff 与 abort 信号/deadline 竞速，提前唤醒；超时/中止时分别落 `budget_exhausted` / `aborted`。新增测试（60s 退避下 120ms abort，<3s 返回）。
4. **无 body / 纯文本 403 网关错误被误判为永久**（`model-errors.ts`）——`403 status code (no body)` / `403 Forbidden` 早退为 `MODEL_ERROR_UNRECOVERABLE`。修复：无 JSON/无鉴权措辞的 403 视为可恢复（有界重试）；JSON 鉴权 403 仍永久。
5. **`solve --gap 0` 无法表达**（`index.ts`）——`parseInt("0") || gapSec` 回退为默认 5。修复：`parseNonNegativeInt` 正确保留 0；新增单元测试。
6. **编排器策略未做范围钳制**（`v1_eval_orchestrator.py`）——直接构造 `Policy(...)`，`--partial-weight 0.5` 等非法值可反转加权。修复：使用 `Policy.from_args(args)` 统一钳制（weights/thresholds/min/max），并修正 `max-minutes < min-minutes` 等边界。
7. **partial 题卡住后永不被降权/写死**（`v1_orch_schedule.py`）——`_profile_for` 先判 partial。修复：连续无进展达到 `stall_after`/`writeoff_after` 时同样降权/写死（含 partial）；有进展的 partial 仍 1.5× 优先。新增测试。
8. **`upsertChallenge` 可回退 `flags_correct` 基线**（`db.ts`）——重试轮用初始列表快照覆盖提交门刷新过的值。修复：`flags_correct`/`flags_total` 单调取大（NULL 不覆盖已知值）；新增单测。
9. **上一轮 handoff 的 `summary/outcome` 可伪造 prompt 分隔块**（`prompts/system.ts`）——模型可将 `PREVIOUS_HANDOFF>>>` / `<<<TASK_DESCRIPTION` 写入 summary 注入下一轮。修复：控制字符压缩、`<<<`/`>>>` 替换为 `‹‹‹`/`›››`、元数据单行化；新增测试。
10. **mock-e2e 的 ok 判据不校验证据内容**——`INVALID_OUTPUT_DIR` 类回归会静默通过。修复：要求至少一条 evidence snippet 实际包含 lab flag；重建镜像后 mock-e2e 以真实 `arona-exec` 通过。
11. 顺带：`tests/helpers/fake-tools.ts` 的 task_finish 正确传递 `partial`；清理残留占位代码；`.gitignore` 忽略 `__pycache__`，测试调用 python 时设 `-B`/`PYTHONDONTWRITEBYTECODE=1` 不污染工作树。

> 上述修复后：`npx vitest run` → 32 files / 276 tests passed；`bash scripts/test.sh` 全 PASS；`secret-scan --include-history` 0 findings；镜像重建 + `image-check.sh` 全 PASS（见 §10.2，以重新构建后的最终数字为准）。


---

## 第二次真实评测后的补充修复（2026-12-27/28）

见 `docs/IMPLEMENTATION_STATUS.md §11`。v1.1 改进在真实平台验证的要点：
- **b-01 从 1/4 到 4/4 满分**（pass 2 partial 21m 1.5× + handoff 续做）；b-02 从 2/6 到 3/6（pass 3 partial）；pass≥2 共追回 6 题（a-08/a-13/a-16/a-05/c-05 + b-01）。
- 第 2 轮初始 prompt 实测含 `Flags already accepted: N / Flags remaining: M` + `PREVIOUS_HANDOFF` + `Resume instructions`。
- `c-03` 仍为模型网关持续 Cloudflare 403 HTML（每轮 8 次恢复后 failed），非恢复逻辑缺陷。
- 编排器 `start_challenge` 连接错误遗留 active 容器导致 slot 空转 8 分钟 → 已修复：连接错误/`already` 时先查 list，available 则复用，否则关闭孤儿再重试；`record()` 合并保留更优 prior final。新增 3 个假 SDK 驱动测试（driver 共 6 tests）。
- 本轮未改动核心 Agent 代码（仅编排器 + 文档）；本地 `npx vitest run` → 32 files / 279 tests passed。
