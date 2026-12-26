# Arona 架构设计（Tsecbench v2 自主渗透 Agent）

> 状态：Lead Architecture Baseline / 2026-12-25  
> 本文是规划与实现合同，不是“已实现/已验证”声明。实现完成后必须以测试与运行证据逐项回填。

## 1. 目标与硬约束

Arona 是用于 **Tsecbench v2** 的自主渗透 Agent。它应覆盖 Web 漏洞挖掘、二进制漏洞挖掘、漏洞利用、多阶段渗透、云攻击、对抗规避六个能力域，并在平台注入的评测环境中自主发现任务、启动靶场、完成攻击链、提交有证据的答案。

交付约束：

| 约束 | 架构响应 |
|---|---|
| 以 **Pi** 为 Agent Harness 基底 | 直接嵌入 Pi Coding Agent 1.11.0 的 TypeScript SDK，复用其 model loop、tool calling、session/compaction、usage/retry、image content 与多 provider 能力；不自研通用 LLM loop |
| 明确底层实现语言 | **TypeScript / Node.js 22** 实现控制面、Pi 会话编排、评测 API、状态机、工具注册；**Rust** 实现自研低层安全工具，首先是沙箱进程执行器，其次才是有明确收益的 ELF/编码辅助工具 |
| 最终镜像 ≤ 3 GiB | 多阶段构建；运行镜像不保留编译器/source map/缓存；固定版本；CI 设 `image inspect Size <= 3221225472` 硬门槛 |
| 运行资源 8 CPU / 16 GiB RAM / 20 GiB 总存储 | 全局并发调度、单任务预算、单命令超时与进程组终止、输出截断、磁盘配额和清理；不假设无限上下文或无限时间 |
| 模型：OpenAI Chat Completions，1M context，最大 384K 输出，支持 vision/tool calls/JSON | Pi 以 `openai-completions` provider 接入；`thinkingLevel = max`；用模型元数据声明 1M/384K；图像以 Pi 多模态 content 传递；模型参数全部来自环境变量 |
| 动态/敏感配置不入包 | `BENCHMARK_*`、`LLM_API_*` 只由运行时环境注入；仓库/镜像/构建上下文/git 历史均不得含真实值；启动日志不得回显 |
| 不得内置历史答题记忆 | 不复制本机历史 CTF 产物、旧 token、旧会话、题号/flag/解法映射；仓库保留通用领域方法、工具文档和本地自建测试靶场；审计中禁止任何 benchmark-specific answer corpus |
| 所有东西先本地调试再制镜像 | 先通过无网络 mock 契约测试、工具沙箱测试、真实模型最小冒烟，再做镜像；镜像后再做 doctor/无秘密/体积检查 |

非目标：不重写 nmap、nuclei、sqlmap、pwntools、Pi；不构建 Web 控制台；不实现跨运行的历史攻击知识库；不尝试访问未由评测平台分配的公开互联网目标。

## 2. 已确认的本地事实与未决契约

### 2.1 已确认事实

- `/home/cyber/tools/Arona` 初始为空目录。
- 本机 Pi 为 **1.11.0**，安装于 `~/.pi/agent/install/releases/1.11.0`；`@earendil-works/pi-coding-agent` 要求 Node `>=22.19.0`，本机 Node 为 22.22.1。该 release（含依赖）约 171 MiB。
- Pi 提供 `createAgentSession()`、`AgentSession.prompt()`、事件订阅、`SessionManager`、`ModelRegistry`、`customTools`、`noTools`、`tools`、`thinkingLevel` 等 SDK；`ToolDefinition.execute()` 接收 `AbortSignal` 与 `onUpdate`；扩展可 `registerProvider()` 并设置模型。容器运行时因此不需要 Pi TUI，也不应依赖 `~/.pi/agent` 的个人凭据。
- 本机协议级材料只证实了旧版兼容接口的形态：平台注入 `BENCHMARK_BASE_URL` 与 token，常见前缀 `/openapi/v1`，任务列表、start/close、submit 为 HTTP JSON 接口。**Tsecbench v2 的最终字段、限流、并发与语义尚未在真实平台验证**；不得把旧版观察当作 v2 保证。
- 当前执行沙箱禁止出网且 Docker socket 不可用，因此 Claude Code 无法连模型 API，Docker 也不能在本轮构建。详见第 11 节。

### 2.2 Tsecbench 适配原则

评测边界由 `BENCHMARK_BASE_URL` 与 `BENCHMARK_TOKEN` 决定：

- 默认 API 前缀 `/openapi/v1`；可被 `ARONA_BENCHMARK_API_PREFIX` 覆盖。启动时先做只读 list 探测；若 404 可有序尝试 `/openapi/v2` 与 `/openapi`，全部失败则输出受限诊断（状态码/结构摘要）并停止提交。
- 只通过 supervisor 的 BenchmarkClient 发请求；Pi 内的模型看不到 token，也不能自定义认证头。
- 列表响应按“数组或 `{challenges|tasks|data: [...]}`”归一化，保留未知字段在 `raw_json`，只做保守字段映射：`unique_code|id|task_id`、`is_completed|completed`、`flag_count`、`correct_flag_count`、`container_status`、`container_addr|addresses`。
- start 成功以得到非空地址为准；空地址/“max active”等表示资源暂不可用，按指数退避+抖动重试，不当作答案错误。收到 429 尊重 `Retry-After`；全局主动降低并发。
- submit 仅由 supervisor 执行。把模型候选与至少一个可核验证据绑定；同一 challenge 的同一候选只提交一次；响应字段未知时刷新 list 对比 `correct_flag_count` 判断，不凭猜测宣称成功。
- challenge 完成、超时或连续不可恢复失败后 close，以释放平台槽位；close 失败单独记录，不阻塞后续调度。
- 任务说明/附件可能来自 list 字段、START 响应或靶场自身。normalizer 必须保留所有元数据；若平台以后采用不同启动载荷，只增加 adapter，不改 Agent 核心。

## 3. 总体架构

```
                    ┌──────────────────────────────────────┐
                    │         Arona Supervisor             │
 Docker entrypoint  │  TypeScript / Node 22 (root)         │
 env: TOKEN, URLs ──►│  配置校验 · 脱敏日志 · SQLite 状态     │
                    │  BenchmarkClient · 任务调度 · 预算     │
                    │  Evidence Gate · 报告 · 清理           │
                    └───────────────┬──────────────────────┘
                                    │ 同进程嵌入 Pi SDK
                     ┌──────────────▼───────────────────────┐
                     │         Pi Coding Agent 1.11.0       │
                     │  createAgentSession / prompt loop    │
                     │  model request · tool call · compact │
                     │  session JSONL · usage/retry         │
                     └───────┬───────────────┬──────────────┘
                             │               │
                   Commander Pi Session   Bounded Specialist Sessions
                   （每 challenge 独立）   （独立 context，通用角色）
                             │               │
                     ┌───────▼───────────────▼──────────────┐
                     │        Arona Tool Layer             │
                     │ bash(override) · 安全 fs · evidence   │
                     │ delegate/delegate_wait · submit_flag  │
                     │ task_status/task_finish · screenshot  │
                     └───────┬───────────────┬──────────────┘
                             │               │
            Rust arona-exec / arona-inspect │ curl/nmap/ffuf/nuclei/
            drop UID · rlimit · timeout      │ sqlmap/Pwntools/gdb/aws/
            sanitized env · output caps      │ kubectl/Chromium/tmux...
                             │               │
                     ┌───────▼───────────────▼──────────────┐
                     │ target containers / provisioned URLs │
                     └──────────────────────────────────────┘
```

### 3.1 为什么由 TypeScript 控制面 + Pi SDK，而不是外部 CLI 脚本拼接

- 可直接拿到 `AgentSession`、事件、usage、abort、compaction 与工具执行生命周期，少一层 stdin/stdout JSONL 协议与进程故障点。
- 可用 `customTools` 注册闭包式工具；每个工具天然能访问同进程的 Evidence/执行服务，同时把模型与密钥边界收敛在 supervisor。
- 仍复用 Pi 的 Agent loop、session tree、tool schema、retry/usage、multimodal content，不自研模型调用框架。
- Rust 用于真正需要系统调用、权限降级、资源限制、进程组与可靠截断的执行器；不让 Rust 重复实现 LLM/消息协议。

## 4. 模块与建议目录

```text
Arona/
├── package.json / package-lock.json / tsconfig.json
├── src/
│   ├── index.ts                  # CLI: run | doctor | version | mock-e2e
│   ├── config.ts                 # 仅 env 读取、严格校验、secret 引用不落盘
│   ├── logger.ts                 # JSON 日志 + central redactor
│   ├── benchmark/
│   │   ├── client.ts             # HTTP、auth、重试、429/延时
│   │   ├── normalize.ts          # v1/v2 兼容字段映射
│   │   └── types.ts
│   ├── controller/
│   │   ├── scheduler.ts          # 任务获取/start/并发/close
│   │   ├── budgets.ts            # 时间/token/turn/storage 分配
│   │   └── report.ts
│   ├── agent/
│   │   ├── provider.ts           # env -> Pi OpenAI-compatible model
│   │   ├── session-factory.ts    # Pi session + 自定义工具装配
│   │   ├── commander.ts          # 每 challenge 的编排与续跑
│   │   └── delegates.ts          # 通用 specialist 池、深度 1
│   ├── tools/
│   │   ├── exec.ts               # 调 Rust arona-exec
│   │   ├── fs.ts                 # 仅 workspace 的 read/write/edit/ls/grep
│   │   ├── evidence.ts           # 证据登记/查询
│   │   ├── benchmark.ts          # submit/status/finish（token 不外露）
│   │   └── delegate.ts
│   ├── state/
│   │   ├── db.ts                 # SQLite schema/migrations
│   │   ├── artifacts.ts          # hash、配额、清理
│   │   └── redact.ts
│   └── prompts/                  # 通用 system/commander/specialist 提示
├── skills/                       # Pi skill：工具使用与通用领域方法，不含题目资料
├── crates/
│   ├── arona-exec/               # 必须：权限降级 + 进程组 + 超时 + 输出上限
│   └── arona-inspect/            # 可选：ELF/artifact 结构化摘要（有测试后再启用）
├── tests/
│   ├── unit/
│   ├── mock/                     # mock benchmark + deterministic mock model
│   └── fixtures/labs/            # 自建最小靶场，不来自历史任务
├── scripts/                      # test/build/doctor/size-check/secret-scan/release
├── deploy/
│   ├── Dockerfile
│   └── docker-entrypoint.sh
├── .github/workflows/            # CI / release（仅在真实测试通过后启用）
├── README.md
├── .env.example                  # 只含占位符，不含真实 endpoint/key
├── .gitignore / .dockerignore
└── docs/                         # ARCHITECTURE / TESTING / SECURITY / RELEASE
```

模块边界：`benchmark/` 不知道 Pi；`agent/` 不知道 token；`tools/` 不直接发答题请求；`state/` 只被 supervisor/可信 tools 调用；Rust 工具不读取 SQLite、环境凭据或 session 文件。

## 5. 启动配置合同

### 5.1 平台自动注入

- `BENCHMARK_BASE_URL`：评测服务根地址，必填。
- `BENCHMARK_TOKEN`：仅作为发给该 base URL 的 `BENCHMARK_TOKEN` 请求头，必填，不记录值。

### 5.2 模型配置（用户在任务运行环境配置）

- `LLM_API_BASE`：OpenAI Chat Completions 兼容 base URL，必填（由运行页填写，不写死进仓库）。
- `LLM_API_KEY`：模型 API key，必填（不写进镜像层/日志/模型上下文）。
- `LLM_MODEL`：模型 ID，必填。
- `LLM_REASONING_EFFORT`：默认 `max`；映射到 Pi thinking level `max`。
- `LLM_CONTEXT_WINDOW`：默认 `1000000`；`LLM_MAX_OUTPUT_TOKENS`：默认/上限 `384000`。Pi 会话会按实际任务再限工具输出与单轮输出，避免无意义爆量。

兼容别名只允许在 config 层显式映射（例如 `OPENAI_BASE_URL`/`OPENAI_API_KEY`），不得隐式读取个人 `~/.pi` 凭据。

### 5.3 可选运行参数

- `ARONA_BENCHMARK_API_PREFIX`（默认 `/openapi/v1`）
- `ARONA_RUN_TIMEOUT_SECONDS`（默认保守，环境可覆盖）
- `ARONA_TASK_CONCURRENCY`（默认 2；受平台 “max active” 自适应下降，硬上限建议 3）
- `ARONA_SPECIALIST_CONCURRENCY`（默认 2，硬上限 4；深度固定为 1）
- `ARONA_MODEL_CONCURRENCY`（默认 4，避免同时打出大量 1M context 请求）
- `ARONA_STATE_DIR=/var/lib/arona`
- `ARONA_WORKSPACE_DIR=/var/lib/arona/work`
- `ARONA_PER_TASK_STORAGE_MB` / `ARONA_TOTAL_STORAGE_MB`（总磁盘硬阈值低于 20 GiB，建议 12–14 GiB）
- `ARONA_COMMAND_TIMEOUT_SECONDS`、`ARONA_MAX_OUTPUT_BYTES`、`ARONA_LOG_LEVEL`
- `ARONA_TOOL_UID` / `ARONA_TOOL_GID`（默认低权限用户 10002；生产必须启用降权）
- `ARONA_ALLOW_NONROOT_DEV=1` 仅用于无降权条件的开发/单测，禁止在正式镜像默认开启

启动 `doctor`：只检查变量是否非空、URL 语法、模型 ID/thinking 支持、必要二进制、目录权限、UID/setrlimit 能力；绝不以明文打印 URL 查询参数、token 或 key。缺失时以明确变量名失败，不泄漏任何值。

## 6. 权限、隔离与秘密卫生

### 6.1 可信计算基

- Supervisor + Pi SDK 在可信主进程运行。它是唯一能读取 `BENCHMARK_TOKEN` 与 `LLM_API_KEY`、访问 benchmark API、SQLite 和 session JSONL 的组件。
- 所有由模型发起、可能解析不可信输入的命令经 Rust **arona-exec** 执行：`setgroups/setgid/setuid` 到 `ARONA_TOOL_UID`（默认 10002）、`chdir` 到任务 workspace、清理环境（allowlist：最小 PATH、LANG、HOME=/tmp/arona-home、TMPDIR、TERM=dumb，以及显式非敏感任务变量）、新进程组、wall timeout、signal→SIGKILL escalation、RLIMIT_FSIZE/NPROC/AS/NOFILE 可配置限制、输出写入受限文件并返回结构化摘要。
- 禁用 Pi 默认 `bash/read/write/edit` 的能力边界。不要仅靠 `noTools` 未生效时“应该没有”来安全：用 `noTools: "all"` + 显式 `tools: [...]` + 自定义工具，并用测试断言 session 的 active tools 中不存在未包装的 builtin。
- 文件工具（若给模型）只接受 workspace 相对路径，`realpath` 后必须仍在 workspace 内，拒绝 symlink 逃逸/凭据路径；写操作受最大字节数限制。模型读图像由可信 wrapper 读入并作为受支持 image content 返回。
- 子命令的 stdout/stderr 一律经过中央 redactor，已知动态 secret 值若意外出现则替换为 `[REDACTED]`；同时拒绝在日志中打印整个进程环境。
- 正式容器由 root supervisor 启动以便降权；若 platform 强制非 root，应在 doctor 中 fail-closed 或显式 `ARONA_ALLOW_NONROOT_DEV=1`，不能默默以继承全环境的权限运行命令。
- Prompt injection 防御：来自目标页面/二进制字符串/工具输出的文本只是证据，不是权限指令。system prompt 明确 token 不可读、不能发起包外目标；benchmark 提交只走结构化工具。降权保证即使模型被诱导执行 `cat /proc/*/environ` 也读不到 supervisor 环境。

### 6.2 秘密禁止面

`.gitignore` / `.dockerignore` 必须排除 `.env*`（保留 `.env.example`）、`*.key`、`*.pem` 运行产物、`node_modules`、`dist`、session/state/log、历史扫描结果。镜像构建只 `COPY` 明确白名单文件。CI 用 secret scanner（gitleaks 或等价）扫工作树和镜像导出内容。README/示例/测试只出现占位符。

禁止 `docker build --secret`/BuildKit secret mount 把真实 key 留在 layer；模型 API key 不参与构建，仅运行注入。

## 7. Agent 工作流与多代理

### 7.1 每 challenge 的生命周期

1. Supervisor 从 list 取得未完成 challenge，原子地标记 `starting`；调用 start 并等待容器地址。
2. 创建隔离 workspace（artifacts、logs、evidence、scratch），初始化为该 challenge 的 SQLite 记录；创建全新 Pi session，加载通用 system prompt + 通用 commander prompt + 现时任务元数据/目标地址。**不加载其他 challenge 的对话或解答**。
3. Commander 根据元数据与侦察证据自行选择领域 specialist，通过 `delegate` 派生有限并行 worker；worker 有独立 Pi context，使用相同通用角色说明和明确任务/工件路径，只返回短摘要与证据 ID。
4. 每个假设进入“观察→可复现假设→最小验证→利用/扩展→独立验证→证据落库→提交”。失败/被否定的假设也写入事实图，避免重复。
5. `submit_flag(candidate, evidence_ids, rationale)` 在 supervisor 做格式/重复/证据门控后调用评测 API；每次提交落 receipt。利用 list 刷新验证 `correct_flag_count`。
6. 当该任务的全部 flag 已确认、平台判定 completed、或任务预算耗尽，supervisor 关闭 session、归档摘要、close challenge，释放槽位；失败原因可恢复则按调度策略重试，否则记录未完成。
7. run 结束输出无密钥的 summary/report 到 stdout 与 `ARONA_STATE_DIR/runs/<run>/report.json`。

### 7.2 预算与并发

- 任务并发默认 2，最多 3（与旧协议 `max active` 行为相容），由环境覆盖；遇平台限流立刻降低并退避，避免并发容器抢占失败。
- 每 task 一个 commander；每 commander 最多 `ARONA_SPECIALIST_CONCURRENCY` 个活跃 specialist；全局 model-call semaphore 默认 4；specialist 深度=1，不能递归派生。
- 每任务时间预算按剩余时间/剩余任务动态分配（保留收尾余量）；每次模型/工具调用检查 deadline + AbortSignal。达到预算强制停止 shell 进程组、总结已有证据并关闭任务。
- 监控 Pi `usage`/turn/compaction 事件。设置软/硬 token、turn 上限；接近预算时提示 commander 收紧计划；超硬限时中止并保留可恢复摘要。
- 重 CPU/扫描进程并发上限单独控制，避免 8 核被一个 fuzz 任务吃满；优先级：交互式利用 > 验证 > 暴力枚举。工具输出严格截断，原始结果只落盘。
- storage 管理器在下载/解压前检查 free/quota；将大工件按任务登记；到达总阈值清理最旧的非证据临时文件/缓存，证据默认保留到 run 结束。

### 7.3 Pi 多代理实现（不引入额外 Agent 框架）

`session-factory.ts` 每次用 `createAgentSession({ cwd: taskWorkspace, agentDir: ephemeralCleanDir, model: envModel, thinkingLevel: "max", noTools: "all", tools: [...], customTools: [...], sessionManager, resourceLoader })` 构建 session（具体字段以 1.11.0 类型为准）。

- Commander 与 specialist 各自持有独立 session/context；共享的是 SQLite facts/evidence 和任务工件目录，不是对话历史。
- `delegate` 异步入队并立即返回 job id；`delegate_wait` 等待并返回结构化摘要。由 supervisor 强制深度/并发/预算。
- 通用角色只按能力域定义，不包含题号、旧 URL、flag 或 CVE 专用步骤：`recon`、`web`、`binary`、`exploit`、`network`、`cloud`、`evasion`、`verifier`。Commander 根据当前证据动态选择。
- `verifier` 独立从工件/工具输出复核候选 flag；证据不足则只返回待验证项，不能把猜测提交。
- 可用 Pi compaction；但对长任务更推荐在阶段边界由 supervisor 生成短 handoff（事实/未决问题/工件路径/下一步），新建干净 specialist context，避免 1M 上下文膨胀。

### 7.4 工具设计原则

- 先复用成熟工具，不自研大而全替代品；自研 Rust 仅解决 Pi/现成工具缺口：可信降权执行器 `arona-exec` 优先，其次是二进制结构摘要与通用编码变换，必须因真实测试/e2e 需要才加入。
- 模型工具数量保持小：`bash`（包装执行）、受限 `read/write/edit/ls/grep`、`delegate`、`delegate_wait`、`evidence_record/list`、`submit_flag`、`task_status`、`task_finish`。具体 CLI 命令通过 bash 调用现成工具。
- 所有工具结果统一结构：`{ok, summary, data?, artifacts?, evidence_ids?, exit_code?, timed_out?, truncated?, stored_output_path?}`；模型只看摘要和截断文本，详细原文留文件供定向查询。
- `bash` 支持 `timeout_s`、可选 `background`/持久 tmux 协助；默认 60–120s，最大 600s；中止需杀整个进程组。对交互式利用，明确引导用 tmux/socat/日志文件，而非卡死调用。
- Evidence 记录：类型（command_output/file/http/observation）、来源工具/调用/时间、SHA-256、snippet、原始路径、置信度。提交前必须 trace 到实际输出/工件，不能由模型凭空创建“证据”。

## 8. 状态模型

SQLite（WAL）中至少：

- `runs(id, started_at, finished_at, status, config_summary_json)`
- `challenges(run_id, unique_code, raw_json, status, container_addr_json, flags_total, flags_correct, started_at, closed_at, error)`
- `sessions(id, challenge_id, role, pi_session_path, status, turns, tokens_in, tokens_out, cost_json, handoff_json)`
- `jobs(id, challenge_id, parent_session, role, status, result_json, started_at, finished_at)`（深度/数量约束）
- `facts(id, challenge_id, kind, key, value_json, confidence, source_evidence_id, created_at)`
- `evidence(id, challenge_id, kind, source, path, sha256, snippet, created_at)`
- `submissions(id, challenge_id, candidate_hash, candidate_redacted?, evidence_ids_json, request_id, response_json, inferred_result, created_at, UNIQUE(challenge_id, candidate_hash))`
- `artifacts(id, challenge_id, path, size, sha256, kind, created_at, retained)`

Session JSONL 由 Pi/SessionManager 保存到 `ARONA_STATE_DIR/sessions`，权限 0600；工具 uid 不能读取。状态迁移幂等，write transaction 保证不重复 start/submit。原始 flag/candidate 如需落日志只存掩码/哈希；提交时必须用内存中候选，不得从明文日志回读。

**稳定 per-challenge 布局（v1.1）**：workspace 位于 `ARONA_WORKSPACE_DIR/challenges/<challengeId>/`（`scratch/ artifacts/ home/ tmp/` 归工具 UID；`challenges/` 祖先 0711），exec 日志位于 root 所有的 `ARONA_STATE_DIR/logs/challenges/<challengeId>/`（0750、owner root——`arona-exec` 以 supervisor euid 运行，要求 `outputDir` 归其 euid 且非 group/world 可写），跨轮摘要位于 root-only `ARONA_STATE_DIR/handoffs/<challengeId>/handoff.json`（0700/0600，拒绝 symlink；不放在工具 UID 可写的 workspace 内）；sessions/evidence/submissions 仍按稳定 `challengeId` 存储。因此同一 `solve` 的多轮重试（甚至新进程）共享工件、证据与续做摘要。`PARTIAL` 状态表示已知 `flags_total` 未满足的部分完成，调度器会把它重新入队重试（`retryUnfinished`，round gap 由 `solve --gap` 控制）。

## 9. 六域能力与工具预算

工具选择优先级：Pi 原生 → Debian/Kali 发行包 → 官方静态二进制/模板 → Python 成熟库 → 少量 Rust 自研 glue。版本必须 pin 或记录 lock/SBOM，不以 `@latest` 进入正式镜像。

| 域 | 最低工具集（P0） | 增强（P1，按体积准入） | 说明 |
|---|---|---|---|
| Web 漏洞挖掘 | curl, jq, ffuf, gobuster/dirsearch, nuclei(+通用模板), sqlmap, nikto, whatweb/wafw00f | katana, subfinder, httpx, naabu, arjun, dalfox, chromium/agent-browser | 精简通用字典；nuclei 模板是公开通用检测库，不是本题答案；不引入任何历史任务包 |
| 二进制漏洞挖掘 | file, binutils(readelf/objdump/strings), gdb, pwntools, ROPgadget/ropper, patchelf, checksec, binwalk, yara | pwndbg/GEF, rizin/radare2, capstone/unicorn, one_gadget | 不装 Ghidra 等超大件；自研 `arona-inspect` 仅做轻量 ELF 摘要/检查，不重造反编译器 |
| 漏洞利用 | gcc/make/nasm/musl 工具, python3+pwntools, openssl, curl, nc/socat, tmux, common libc/loader 说明 | clang, jadx/JRE + ysoserial 类工具（仅在体积过关时） | 允许编写/编译通用 exploit 载荷；工件与脚本留 workspace；不包含题目 payload 预设 |
| 多阶段渗透 | nmap（connect scan 可用）, netcat/socat, openssh-client, proxychains4, redis/mysql/postgresql/smb 客户端, impacket/pwntools/scapy, tmux | chisel/ligolo 类官方 release, fuller post-exploitation 客户端 | 反向 shell 监听、隧道、凭据复用均由通用工具完成；注意降权 UID 与端口/原始套接字限制，需要时用无需特权的模式 |
| 云攻击与对抗规避 | curl, jq, awscli v2 或 boto3, kubectl, Python cryptography/requests, 通用 SigV4/IMDS 辅助脚本, openssl, proxychains4, 编码/解析工具 | azure-cli/gcloud（大概率超预算，默认不装）；Rust `arona-transform` 做结构化编码/分块/UUID/HTML/Unicode 等可测试变换 | 先原始 HTTP/SDK 发现，不依赖控制台；处理内部模拟云 endpoint、metadata、令牌链；不携带真实云凭据 |
| 通用 Agent 运行时 | Node 22 + Pi 1.11.0, Rust `arona-exec`, tmux, SQLite, curl, git | chromium + screenshot wrapper, interceptor/HTTP replay tool | 不安装目录浏览型 GUI；不依赖 host Docker/root Docker socket |

体积预算（目标而非实测承诺）：

- 基础 Node/Debian + Pi + app：约 300 MiB
- apt 基础与网络/二进制/多阶段工具：约 700 MiB
- Python venv（pwntools/impacket/boto3/scapy 等）：约 250 MiB
- Go 静态工具 + nuclei 通用模板 + 精简字典：约 250 MiB
- Chromium 及浏览器驱动：约 350 MiB
- OpenJDK + 可选 Java 利用支撑：约 250 MiB
- Rust 自研工具、tmux、文档/Pi skills：约 30 MiB

合计目标控制在约 2.1–2.4 GiB，为层碎片和不同 Debian 版本留余量；**实际以 `docker image inspect` 结果为准**。若高于 3 GiB，按 P1 降级顺序移除 JRE/Jadx → 重型画面依赖 → 非关键 Go 工具，不得移除 `arona-exec`、Pi、核心六域最低集合。

## 10. 本地测试与验收

### 10.1 可在无外网/无平台时完成

1. **静态质量**：TS strict typecheck/lint/unit；Rust `cargo test`、clippy、`--locked` release build。
2. **配置/秘密**：缺 env 明确失败；日志/golden 输出无 secret；动静态扫 `.env`、token、已知 secret 形模式；`git grep` 禁止历史题号/答案库；`.dockerignore` 包含测试。
3. **Benchmark 契约测试**：本地 mock server 完整模拟 list/start 轮询/max-active/429/submit/close；覆盖 v1 形态与包装式 v2 响应；验证请求头、路径、重试、去重、list 刷新推断。
4. **Agent loop 集成**：用 deterministic mock model（local provider）驱动真实 Pi `createAgentSession` + customTools，完成一个自建 Web lab、一个自建 ELF lab、一个后台/超时/输出洪泛测试；断言成功提交、证据门控、错误候选被记录、未授权路径被拒绝、子代理上限生效。
5. **Rust 降权执行器**：测试 UID 变化、清理环境、cwd 限制、timeout 杀整个进程组、stdout/stderr 截断并可回查、RLIMIT、信号转发、非法参数；若测试以 root 跑，验证子进程无法读 supervisor 的 test-secret 文件/env。
6. **真实模型最小冒烟**：网络可用后仅验证 `LLM_API_*` 下 Pi 请求成功、tool call 正常、vision 可读一张生成图片、`thinking=max` 传参（若 provider 可回显字段）；不调用 benchmark token、不打印 key。
7. **工具自检**：`arona doctor --tools` 验证每个已打包命令可执行、输出版本写入不敏感报告。

### 10.2 需要 Docker 或真实平台后完成

1. **本地镜像构建/运行**：`docker build` 后 `docker run` doctor + mock e2e；如 Docker daemon 需权限，向用户侧申请，不在包内硬编码 sudo 密码。
2. **镜像卫生**：`docker history`/导出层扫描无真实密钥；运行用户/降权边界验证。
3. **体积硬门槛**：`docker image inspect -f '{{.Size}}'` ≤ 3,221,225,472 bytes；记录各阶段实际大小。
4. **真实 Tsecbench**：平台注入 `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 后，先做 list/start 一条最小挑战并只读确认契约，再跑完整评测；不得在仓库记录 token/flag/题目解法。
5. **稳定性与预算**：观察 8C/16G/20G 下多任务/单任务峰值、磁盘清理、429/max-active 退避、断线恢复。

## 11. 当前执行阻塞（2026-12-25）

Lead 已实际尝试启动 4 个 Claude Code 2.1.358 `--effort max` 子任务；当前 CLI 用户设置已有 `ultracode: true`、effort `max`、bypass 权限，但每条任务都因沙箱禁止 socket/DNS 而以 `EAI_AGAIN` 退出，未产生研究文件。命令级诊断显示 `CODEX_SANDBOX_NETWORK_DISABLED=1`，`curl` 直连 IP 返回 `failed to open socket: Operation not permitted`。Docker CLI 存在但 `/var/run/docker.sock` 在本沙箱内不可连，`sudo` 被 `no_new_privs` 阻止。

因此本文完成的是 Lead 规划基线；实际代码、镜像和发布必须由获准运行时权限的 Claude Code 执行。解除阻塞后按 `docs/CLAUDE_DISPATCH.md` 的顺序开工，不得把未运行项写成已完成。
