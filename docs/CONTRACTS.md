# Arona 冻结接口与实现合同（v0.1）

> 配合 `docs/ARCHITECTURE.md` 与 `docs/CLAUDE_DISPATCH.md` 使用。本文把第一波并行开发依赖的接口、错误语义与可测不变量冻结下来。除非主负责人明确修订，worker 不得各自发明不兼容字段。
>
> 本文仍属于规划合同；所有“通过”表述都是待验证的验收条件。

## 1. Secret 类型与配置

### 1.1 SecretString 不变量

- 只从环境变量构造；构造后不得通过 `JSON.stringify`、模板字符串、`console.log`、Error 属性或子进程 env 暴露。
- 提供显式 `revealForTrustedUse()`，仅 BenchmarkClient 与 Pi auth 解析在内存中调用。
- `toString()`/`toJSON()` 固定输出 `[REDACTED]`；长度只允许返回区间（如 `>=16`），不允许返回真实长度。
- redactor 在启动时登记 `BENCHMARK_TOKEN`、`LLM_API_KEY` 的值；任何日志/output 写出前替换成 `[REDACTED]`。同时覆盖常见意外形态（`Authorization: Bearer ...`、`BENCHMARK_TOKEN: ...`、`api_key=`），但不把“检测到的秘密”写进日志。

### 1.2 Config 合同（语义字段）

| 分组 | 字段 | 默认/规则 |
|---|---|---|
| benchmark | `baseUrl` | 必须来自 `BENCHMARK_BASE_URL`；只允许 http/https，无 userinfo；去末尾 `/` |
| benchmark | `token` | 必须来自 `BENCHMARK_TOKEN`；非空；SecretString |
| benchmark | `apiPrefix` | `ARONA_BENCHMARK_API_PREFIX`，默认 `/openapi/v1` |
| benchmark | `requestTimeoutMs` | 默认 20,000；错误信息只含变量名/状态码 |
| model | `baseUrl` | 必须来自 `LLM_API_BASE`（可显式兼容别名）；不写死 |
| model | `apiKey` | 必须来自 `LLM_API_KEY`（可显式兼容别名）；SecretString |
| model | `id` | 必须来自 `LLM_MODEL` |
| model | `reasoningEffort` | `LLM_REASONING_EFFORT`，只接受 Pi 支持的 `off|minimal|low|medium|high|xhigh|max`，默认/要求生产为 `max` |
| model | `contextWindow` / `maxTokens` | `LLM_CONTEXT_WINDOW` 默认 1,000,000；`LLM_MAX_OUTPUT_TOKENS` 默认且硬上限 384,000 |
| runtime | `stateDir` / `workspaceDir` | 默认 `/var/lib/arona`、`/var/lib/arona/work`；解析为绝对路径，禁止指向 `/proc`、`/sys`、`/dev` 或 benchmark/log 目录 |
| runtime | `runTimeoutSeconds` | 必须可覆盖；为 0/非法时拒绝启动 |
| runtime | `taskConcurrency` | 默认 2；合法范围 1..3；收到平台容量错误时只能下调 |
| runtime | `specialistConcurrency` | 默认 2；范围 0..4；0 表示禁用 delegate |
| runtime | `modelConcurrency` | 默认 4；合法范围 1..8 |
| runtime | `commandTimeoutSeconds` | 默认 90；合法范围 1..600 |
| runtime | `maxOutputBytes` | 默认 65,536；范围 1..1,048,576 |
| runtime | `perTaskStorageMb` / `totalStorageMb` | 默认 512 / 12,288，必须小于 20 GiB 安全线 |
| isolation | `toolUidMin` / `toolUidMax` | 默认 20000..29999；每活跃任务分配唯一 UID，不得与 0/系统 UID 冲突 |

校验错误以 `ConfigError { variable: string, reasonCode, ... }` 表示，绝不包含 env 值。`doctor` 输出为每个项 `SET|MISSING|INVALID` 与稳定 reason code，不输出 URL（即使 URL 未必机密）或任何头。

## 2. Pi 1.11.0 集成合同

以下接口已从本机 Pi 1.11.0 的类型声明确认，Claude 实现时仍须以编译和真实运行验证。

### 2.1 Model/provider 装配

推荐在内存中注册 Arona provider，不让 Pi 读取用户 `~/.pi/agent`：

```text
ModelRuntime.create({
  modelsPath: <empty or null>,       // 禁止读取个人 models.json
  authPath: <每次进程启动的 0700 临时路径>,
  allowModelNetwork: false,
  refreshOnCreate: false
})
registerProvider("arona", {
  name: "Arona",
  baseUrl: config.model.baseUrl,
  api: "openai-completions",
  apiKey: "$LLM_API_KEY" 或内存解析值；不得写入任何文件,
  models: [{
    id/name: config.model.id,
    api: "openai-completions",
    baseUrl: config.model.baseUrl,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: config.model.contextWindow,
    maxTokens: config.model.maxTokens,
    cost: zero cost rates,
    thinkingLevelMap: { max: "max", 其他层级按 provider 能力明确 null/映射 }
  }]
})
model = modelRuntime.getModel("arona", config.model.id)
```

不变量：

- `session.model.api === "openai-completions"`，`thinkingLevel === "max"`。
- `session.getActiveToolNames()` 严格等于 工具清单，不含未包装的 builtin `bash/read/write/edit`。
- 模型 key 不出现在临时配置文件、Pi session header、启动日志、错误诊断、容器 image layer。
- 通过 Pi SDK 的事件/usage 或本地 mock provider 验证 tool calls、image input、max reasoning 映射；若上游 provider 忽略 `max` 字段，记录兼容性风险而非谎称已强制。

### 2.2 ResourceLoader 与 Session

使用显式 `DefaultResourceLoader` 或等价的 `ResourceLoader`，消除个人配置和项目自动发现：

- `cwd = taskWorkspace`（每任务新建空目录）
- `agentDir = <ephemeral clean dir>`，不指向宿主机 `~/.pi`
- `noExtensions: true`、`noContextFiles: true`；只显式加入 Arona 只读仓库中的通用 `additionalSkillPaths` 或直接把简短通用方法放入 system prompt
- `systemPromptOverride` 返回 Arona 通用安全/任务/工具规则；`appendSystemPromptOverride: () => []`
- `SettingsManager.inMemory(...)`，明确开启/关闭 compaction/retry 的受控设置
- `SessionManager.create(...)` 把 JSONL 放在 root-only state 目录（权限 0600）；永不把 session 写进 challenge workspace
- `createAgentSession({ model, thinkingLevel: "max", modelRuntime, resourceLoader, sessionManager, settingsManager, cwd, noTools: "all", tools: CUSTOM_TOOL_NAMES, customTools })`

生命周期：

- 订阅事件用于审计/usage；不要把所有 message content 直接打到 stdout。完整 transcript 留在 0600 session 文件，诊断日志只写事件类型、调用 ID、计数与脱敏摘要。
- 每次 `prompt()` 包在 supervisor 的 deadline/watchdog 中；超时调用 `session.abort()`，再等待/确认 run 结束，随后 `dispose()`。
- 同 session 正在 streaming 时的新输入只可用 `steer()`/`followUp()`；不要让并行调用同一 `session.prompt()`。
- 每个 challenge 新建 commander session；specialist 通过独立 `createAgentSession()` 创建，独立 context，不把 parent transcript 整段拼接后传入。限制深度为 1，并受数量、并发与预算约束。
- delegate 与 parent 的通信走 SQLite job 表与 supervisor 注入后续提示，不依赖第二套 LLM 循环。

### 2.3 Tool 列表与优先级

首版可直接暴露给模型：

1. `arona_bash`（建议对外名仍为 `bash` 或清晰专用名）：经 `arona-exec`，任务 workspace、低 UID、超时、输出截断、脱敏。
2. `arona_read` / `arona_write` / `arona_edit` / `arona_grep` / `arona_ls`：若提供，必须只作用于任务 workspace；若要减少实现量，可先只提供 read/write 与 bash，后续按失败样本再补。
3. `arona_delegate` / `arona_delegate_wait`：仅 commander 可调用，specialist 会话中不注册两者。
4. `arona_record_evidence` / `arona_list_evidence`：证据落库/查询。
5. `arona_submit_flag`：仅 commander 可调用；token 在闭包内，工具入参没有请求头/URL。
6. `arona_task_status` / `arona_task_finish`：读取/陈述 supervisor 管理的状态。

工具结果必须同时包含人类可读的短文本内容和可供代码/测试读取的 `structuredContent`（若 Pi 支持）或 `details`。所有路径返回 workspace-relative 路径，不泄漏内部 state 绝对路径。

## 3. BenchmarkClient 合同

### 3.1 请求

- Header：`BENCHMARK_TOKEN: <secret>`、`Accept: application/json`、`User-Agent: Arona/<version>`；仅 POST JSON 时加 `Content-Type: application/json`。
- 不把 token 放查询参数、URL、日志、错误对象或 response 缓存。
- 路径：`<baseUrl><prefix>/challenges` list；`POST .../challenges/start?unique_code=<encodeURIComponent(code)>`；`POST .../challenges/submit` body `{unique_code, flag}`；`POST .../challenges/close?unique_code=...`。
- token 或字段不符时，不要盲目访问任意用户 URL；所有 URL 只由已验证 base + 固定 path 构造。

### 3.2 响应与归一化

保守读取，未知字段保留：

```ts
interface NormalizedChallenge {
  uniqueCode: string;
  name?: string;
  descriptionText?: string;
  rawPublic: JsonObject;              // 不含认证信息; 限制深度/字符串长度
  isCompleted: boolean;
  flagsTotal: number | null;
  flagsCorrect: number | null;
  containerStatus: string | null;
  addresses: string[];                // 仅来自本次 API 返回
}
```

- 接受顶层数组或 `{challenges}`/`{tasks}`/`{data}`；字段别名：`unique_code|id|task_id`、`is_completed|completed`、`flag_count|total_flags`、`correct_flag_count|correct_flags`、`container_addr|container_address|addresses`。
- 地址可能为 `host:port`、`http(s)://...` 或数组；不因为地址格式未知而丢弃记录，保留原始字段并标记 `addressNeedsInspection`。
- 结构错误抛 `ContractError`，仅含字段路径与形态，不含原始响应全文。
- 响应体设上限（默认 4 MiB）；超限直接失败，避免恶意/异常响应耗尽内存。

### 3.3 Error taxonomy 与重试

| 类型 | 触发 | 处理 |
|---|---|---|
| `AuthError` | 401/403 | 不重试；fail-fast；绝不打 token |
| `PrefixUnavailable` | 探测阶段 404 | 仅在有序 prefix 候选中前进 |
| `CapacityUnavailable` | 429/`max active`/`no available slot` | 释放任务槽位，指数退避+抖动；下调并发 |
| `TransientError` | DNS/连接重置/超时/5xx | 有界重试；GET/list 可安全重试 |
| `ContractError` | JSON/必需字段异常 | 有限重试一次；仍失败则记录不可恢复，不提交猜测 |
| `SubmissionRejected` | 明确错误答案 | 记录 hash/拒绝原因，不立即重复提交 |
| `SubmissionAmbiguous` | 传输在服务端处理后中断/响应未知 | 先 list 刷新核验，再决定是否重试，避免重复 |

- start/close 重试必须有相同幂等键/相同 `unique_code`；start 返回非空 `container_addr` 即成功，即使 HTTP 状态非 200，但若明确错误文字则不得误判。
- submit 请求必须经 `SubmissionLedger` 唯一键去重；网络模糊态优先刷新 list，不立即重发。
- 所有等待都由 supervisor 检查全局/任务 deadline。

### 3.4 Scheduler 状态机

```text
DISCOVERED → STARTING → ACTIVE → SUBMITTING? → COMPLETED
                 │          ├→ PARTIAL                 (some flags accepted, total known & unmet; retryable)
                 │          ├→ BUDGET_EXHAUSTED
                 │          └→ FAILED_RETRYABLE / FAILED_TERMINAL
                 └→ CAPACITY_WAIT → STARTING
任意已启动终态 → CLOSING → CLOSED（close 失败只记录，不覆盖主结果）
```

**Completion semantics (v1.1, multi-flag):**
- `COMPLETED` is written only when the platform reports completion OR the known `flags_total`
  is satisfied (`flags_accepted >= flags_total`) OR the total is unknown and the commander
  reported `completed` with progress. A commander outcome of `completed` with a known unmet
  `flags_total` is downgraded to `partial` by both the runner and the scheduler
  (`INCOMPLETE_FLAGS`), so it stays in the retry pool (`retryUnfinished`) instead of closing.
- `CommanderOutcome.status` adds `"partial"` (see `src/contracts.ts`); `SchedulerState` adds
  `"PARTIAL"`; `TOOL task_finish` accepts `partial` and rejects `completed` while flags remain.
- `retryUnfinished` re-queues every outcome except `completed` and `capacity`.
- `roundGapMs` (set from `solve --gap`) bounds the inter-round sleep.

不变量：

- 每个 `unique_code` 同时至多一个 ACTIVE slot；全局 ACTIVE ≤ `taskConcurrency` 且 ≤ 3。
- `submit_flag` 只在 ACTIVE challenge 上工作；候选 hash 未提交过；证据属于同一 challenge。
- 提交成功后以 submit 明确确认或 list `flagsCorrect`/`isCompleted` 刷新为准；无法确认则为 ambiguous/待核验，不能记为成功。
- 结束后必须释放槽位并尝试 close；所有任务路径都要经 `finally`。
- 任务时间预算 = 剩余 run 时间/剩余待处理任务的可配置分配，并保留清理/收尾时间；不得超 run deadline。
- 任务列表出现未知结构/额外域时保留原文供 commander 读取；不按硬编码题号/域名做特判。

## 4. Evidence 与 Submit Gate

### 4.1 EvidenceRecord

```ts
interface EvidenceRecord {
  id: string;                         // ulid/uuid; 同 challenge 唯一
  challengeId: string;
  kind: "command_output" | "file" | "http" | "observation";
  sourceToolCallId: string;
  artifactPath?: string;              // workspace-relative
  sha256?: string;
  snippet: string;                    // <= 4 KiB, 脱敏/截断明确标记
  confidence: "observed" | "verified" | "hypothesis";
  createdAt: string;
}
```

- `command_output` 只能从真实 `arona-exec` 记录派生；模型不能裸传任意“证据文本”冒充已运行命令。
- `file` 必须存在且经 supervisor 计算 hash/大小；路径不能逃出 workspace。
- `observation` 必须绑定现有 toolCallId 的输出/artifact；不能凭空创建 judged evidence。
- 同一证据重复引用返回既有 ID；证据写入事务失败不得让 submit 通过。

### 4.2 Candidate 与提交

- 输入：`{candidate: string, evidenceIds: string[], rationale: string, confirmedByVerifier?: boolean}`。
- 候选必须是有限长度的非控制字符字符串（建议 4..4096 bytes，trim 仅去首尾空白）；不做 flag 格式猜测/不从题号推导。
- Gate：至少 1 条同 challenge 的有效证据；candidate hash 未在 ledger；是否已通过 verifier 可配置为软要求（默认建议需要，若为抢时或任务元数据允许可由 commander 证据直接提交并留下 rationale）；提交次数不超过每任务上限：显式配置 `maxSubmissionsPerTask` 时为硬上限；未显式配置时默认 `max(16, flags_total * 4)`（多 flag 任务按 flag 数缩放；flag 总数未知时为 16）。`arona_submit_flag` 回执与 `remainingAttempts()` 暴露 `attempts_remaining` / `attempts_limit`。
- Ledger 以 `sha256(challengeId + "\0" + normalizedCandidate)` 唯一。数据库/日志只保存 hash；明文候选只在内存构造 HTTP body，响应解析后立即丢弃。
- 拒绝候选不得自动枚举/爆破；commander 必须回到新证据/新假设。防止把评测 API 当作 flag oracle。
- 收到明确错误后，记录 `rejected` 并对同一候选永久去重（本 run 内），且降低自动提交速率。

## 5. Rust `arona-exec` 合同

### 5.1 调用协议

Node supervisor 把模型请求转换为受验证 JSON 经 stdin 传给 root 所有的 `arona-exec --json`；stdout 只输出一个 result JSON（诊断写 stderr，且同样脱敏）。示例字段：

```json
{
  "schemaVersion": 1,
  "requestId": "tool-call-id",
  "challengeId": "opaque-id",
  "uid": 20001,
  "gid": 20001,
  "cwd": "/var/lib/arona/work/run/task/scratch",
  "workspaceRoot": "/var/lib/arona/work/run/task",
  "argv": ["/bin/bash", "-lc", "<command>"],
  "env": {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/var/lib/arona/work/run/task/home", "TMPDIR": "/var/lib/arona/work/run/task/tmp", "LANG": "C.UTF-8", "TERM": "dumb"},
  "timeoutMs": 90000,
  "maxOutputBytes": 65536,
  "maxFileBytes": 536870912,
  "rlimits": {"nofile": 1024, "nproc": 256, "fsize": 536870912, "as": 8589934592}
}
```

- Worker 不得传入原始 `process.env`、认证头、session 路径、state DB 路径。
- `workspaceRoot` 必须由 supervisor 创建并归属对应任务 UID；`cwd` realpath 后必须在 workspaceRoot 内，否则拒绝。
- `arona-exec` 的执行顺序：验证参数 → 在隔离前保存 cwd/argv/env → 设置 rlimits → 清理进程环境并构造最小 env → setgroups/setgid/setuid → chdir → 新 session/进程组（`setsid` 或等价）→ exec。
- 任一步失败必须在降权/执行前以结构化错误退出，不 fallback 到继承环境或 root 运行。

### 5.2 超时、输出、清理

- 超时：SIGTERM 给整个进程组，短暂 grace（默认 2s）后 SIGKILL；等待并 reap；结果 `timed_out: true`，禁止把超时或非零退出误报为成功。
- 输出：并发 drain stdout/stderr，避免子进程因 pipe 满阻塞；每流最多保存 `maxOutputBytes`，超过继续 drain 但标记 `truncated: true`。保存到 root-only 日志路径，返回截断后摘要和路径（代码侧路径不可给模型；模型拿到 tool-visible artifact ID）。
- 退出：区分正常退出码、被信号终止、超时、spawn/setuid/cwd 错误；返回 duration、stdout/stderr 摘要、exitCode/signal、truncated、output artifact IDs。
- 资源：RLIMIT_NPROC 主要约束目标 UID；Node supervisor 本身 root 不受影响；FSIZE/AS/NOFILE 在子进程生效。
- 任务收尾：supervisor 以 root 枚举并 SIGTERM/SIGKILL 该任务 UID 的所有残留进程（包括 tmux/后台监听），再清理/归档 workspace；不得误杀其他任务 UID。
- 注入测试：父进程存在 `TEST_SECRET`，子进程 `env` 不含它；低 UID 读父 `/proc/<pid>/environ` 被拒绝；超时子进程的 grandchildren 同样被杀；输出洪泛不 OOM 且原命令结束；路径/symlink 逃逸失败。

### 5.3 安全边界

- 不提供任意 `uid=0` 请求；uid/gid 限制在配置的 20000..29999（或测试使用显式允许的临时范围）。
- 不在 executable path 外解析 shell 魔术；默认让 `/bin/bash` 自己处理命令字符串，但 supervisor 不做脆弱正则“命令过滤”。真正安全依赖 UID/namespace/环境隔离；命令级 deny 只能作为额外防御而非唯一防线。
- 不接受用户/模型可控的环境变量名列表；仅工具层白名单字段。若任务需要额外 env，由 supervisor 显式生成非敏感值。

## 6. Storage 与 Artifact 合同

- 所有运行文件位于 `stateDir`；**稳定的 per-challenge 布局（v1.1）**：workspace = `work/challenges/<challengeId>/`，exec 日志 = `logs/challenges/<challengeId>/`，跨轮摘要 = `handoffs/<challengeId>/handoff.json`（均按内部稳定 id，与 `runId` 无关，跨轮/跨进程复用；`state/sessions/` 仍按 challengeId 存放 root-only JSONL）。路径 ID 由内部生成的 UUID/哈希，不直接把不可信 `unique_code` 当路径名。
- Workspace 子目录：`scratch/`、`artifacts/`、`home/`、`tmp/`；工具 UID 拥有这些目录（0750）；`work/` 与 `work/challenges/` 祖先 root 所有 0711。**exec 日志目录保持 root 所有 0750**（`arona-exec` 以 supervisor euid 运行，要求 `outputDir` 归其 euid 且非 group/world 可写；同时保证工具 UID 不能读写/篡改 stdout/stderr 工件）；`state/logs` 树不向工具 UID 开放。
- **跨轮摘要 handoff 位于 root-only `ARONA_STATE_DIR/handoffs/<challengeId>/handoff.json`（目录 0700、文件 0600）**，绝不放在工具 UID 拥有的 workspace 内（否则工具 UID 可重命名/替换目录或以 symlink 诱导 root supervisor 写任意文件）；`src/state/layout.ts` 读写前对路径各组件做 symlink 检查。GC 不触碰该目录。
- 跨轮续做：每轮结束由 commander/supervisor 写入 handoff（outcome、flagsAccepted/Submitted/Total/Remaining、recoveryAttempts、summary、evidenceCount、round），下一轮 `buildTaskPrompt` 以 untrusted data 块注入 `artifacts/plan.md` 与续做指引。模型文件工具额外保留 `.arona-supervisor` 路径拒绝作为纵深防御。
- 每次下载/解包/工具输出前检查 per-task/total 配额；超过时先清理 expired scratch/cache，保留已登记证据并标记 quota error；不得盲目写满 20 GiB。
- Artifact 记录 size、sha256、MIME/类型（可后验）、challenge、createdAt。大文件只保留必要摘要/哈希；默认 --run 结束可按配置清理。

## 7. Mock E2E 场景（实现前先写测试）

本地测试不得使用真实模型或 benchmark；`tests/mock/model-server` 模拟 OpenAI Chat Completions（可选 stream/tool_calls/图像输入校验），`tests/mock/benchmark-server` 模拟 API。

必须覆盖：

1. **Happy path**：list 返回两题，start 一题返回容器地址；fake model 调用 `arona_bash` 得出自建 lab 的 fake flag，登记证据，`arona_submit_flag` 发 POST，mock 更新 `correct_flag_count`，close 调一次。
2. **Capacity**：start 先返回 `max active`/429 两次再成功；scheduler 未崩溃、未超并发、最终成功。
3. **Idempotency**：相同 candidate/evidence 重放 submit，不产生第二个 POST；重启/重载状态后可恢复。
4. **Auth/contract**：401 fail-fast；list 字段缺失只报字段路径；错误响应绝不泄漏 token/key。
5. **Tool isolation**：`arona_bash` 不继承 secret env；尝试读 parent `/proc` 失败；workspace 外路径写失败；10 分钟命令被预算中止并杀子孙；50 MiB stdout 被截断且进程能正常结束。
6. **Delegation**：commander 派生两个 specialist，超并发/深度被拒绝，结果只回摘要+证据 ID；specialist 无法调用 submit。
7. **Budget/quota**：接近 deadline 时停止新任务、结束当前、close；写满 per-task 配额时错误可观测且不突破 total。
8. **Vision/tool schema**：fake model 收到 image content 与 tool 调用；session.activeTools 精确匹配允许清单；系统 prompt 不包含 secret。

## 8. 模型层错误恢复与多 flag 续做（v1.1 合同补充）

### 8.1 Model-layer transient error recovery

- Pi 把 provider/gateway 失败归一为 assistant 消息 `stopReason:"error"` + `errorMessage`（`session.prompt()` 正常 resolve），也可能抛错；commander 的 driver loop 对两者统一处理。
- 分类器 `src/agent/model-errors.ts#classifyModelError`：
  - **recoverable**：403 HTML 网关/WAF 页面、408/409/425/429、5xx（含 Cloudflare 520–526/529）、连接重置/超时/流中断/网关 "temporarily unavailable"、无状态的 `ECONNRESET`/`fetch failed`/`socket hang up` 等；
  - **permanent**：401/400/402/404/405/413/422 等、`invalid_api_key`/`forbidden_api_key`/`api key revoked`、配额/计费/策略、`model_not_found`、context length、请求过大等（不重试）。
- 可恢复错误：在**同一 session** 上（Pi 已从 model projection 移除失败的 assistant turn）发送通用续跑消息 `MODEL_RECOVERY_PROMPT`（先刷新 `arona_task_status`、检查已有证据/工件、从剩余 flag 继续），指数退避（`ARONA_MODEL_RECOVERY_BASE_MS` 默认 2000，`ARONA_MODEL_RECOVERY_MAX_DELAY_MS` 默认 60000），最多 `ARONA_MODEL_RECOVERY_MAX_ATTEMPTS`（默认 8）次；已接受的 flag/提交/证据不丢。
- 恢复中止时：仍有预算不足则 `budget_exhausted`；达上限报 `MODEL_ERROR_UNRECOVERED`；永久错误报 `MODEL_ERROR_UNRECOVERABLE`；若已接受部分 flag 则 outcome 为 `partial`（保留进度供重试）。
- 日志事件：`model_error_recovery`（attempt/maxAttempts/delayMs/summary）、`model_error_unrecovered`、`model_error_unrecoverable`；session `handoff_json` 记录 `recoveryAttempts`。

### 8.2 Multi-flag tools / prompt contract

- `arona_task_status`：`flags_accepted`（supervisor 视图，含平台基线与 DB 接受）、`flags_accepted_total`、`flags_total`、`flags_remaining`、`challenge.flags_remaining`；`is_completed` 仅在平台 `isCompleted` 或 `flags_correct >= flags_total`（已知）或本地 `COMPLETED` 且计数一致时为 true——部分 flag 时不得误报 true。
- `arona_task_finish`：允许 `completed | partial | budget_exhausted | failed`；已知剩余 flag 时拒绝 `completed`（`ok:false, error:"INCOMPLETE_FLAGS"`，返回 accepted/total/remaining 并引导继续），不触发 `onFinish`。
- `arona_submit_flag`：回执 `data.attempts_remaining` / `attempts_limit`（见 §4.2 缩放规则）。
- `buildTaskPrompt`：`Flags total / Flags already accepted / Flags remaining`、`Multiple flags / parts` 纪律段、`<<<PREVIOUS_HANDOFF` untrusted 块与 `Resume instructions`（详见 `src/prompts/system.ts`）。
- 技能 `skills/task-triage-and-hypothesis-tracking` 与 `skills/evidence-and-submission-discipline` 同步多 flag 纪律（部分 flag ≠ 完成、跨轮交接）。

### 8.3 Delegate caps（配置化，安全边界不变）

- `ARONA_DELEGATE_DEADLINE_CAP_SECONDS`（默认 480，30..3600）、`ARONA_DELEGATE_MAX_TURNS`（默认 60，5..400）、`ARONA_DELEGATE_MAX_TOKENS`（默认 1000000，50000..12000000）。
- 仍受 parent task deadline 截断、深度固定 1、队列上限 `limit + 2`、specialist 无 submit/delegate/finish、`abortAll()` 清理。

## 9. 接口修订规则

- 任何 worker 发现 Pi SDK 类型与本文不一致，先改文档/接口测试并经主负责人审阅，再改实现；不得静默改变字段语义。
- 任何新增暴露给模型的工具，必须同步：TypeBox schema、结构化结果、权限检查、日志脱敏、失败测试、镜像/工具文档。
- 任何为 benchmark 特判的字段/题号/域名/flag 格式都是红旗；只有通用协议兼容和通用能力保留。
