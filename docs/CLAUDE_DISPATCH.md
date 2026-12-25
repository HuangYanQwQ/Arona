# Arona —— Claude Code 执行手册（Lead Dispatch）

> 给获准联网/构建权限的主负责人执行。模型用默认即可，`--effort max`，沿用用户 `ultracode: true`。最大并发 10。所有代码、测试、镜像与文档实现由 Claude Code 子代理完成；Lead 只读审查、验收和决定下一批指令。
>
> 输入合同：`docs/ARCHITECTURE.md` 与 `docs/CONTRACTS.md`。不得把本机 `/home/cyber/Downloads/tsec`、`tools/ARTEX/data`、旧会话或任何历史题解/flag/token 复制到仓库；只可做通用协议设计的抽象。真实 API key/token 永不写入 prompt 产物、补丁、日志或提交。

## 0. 开工前门禁（Claude 主负责人先做）

1. 验证运行环境：网络能访问模型 endpoint；Docker daemon 可构建；Git 可用。绝不打印 secret；只报告 `SET/MISSING` 和 HTTP 连通状态。
2. 审查 `docs/ARCHITECTURE.md` 与 `docs/CONTRACTS.md`，创建 `docs/IMPLEMENTATION_STATUS.md`，把每条架构/接口合同变成可验证 checklist（初始全部 TODO）。
3. 初始化 git（如尚未初始化），先提交 Lead 规划文档为基线；之后每个 worker 用独立分支/worktree，避免并发写冲突。
4. 用 `node --version`、`pi --version`、`cargo --version`、`docker version` 记录实际版本；不假设本机安装状态在容器内相同。
5. 建立共享接口/数据模型后才并发实现，禁止多个 worker 同时改 `package.json`、共享 types、README 或锁文件；由主负责人独占整合权。

## 1. 并行分工提案（第一波，并发 ≤ 10）

建议主负责人自身 = 整合/接口 owner，另开 6–8 个 worker。每个 worker 必须写明：只改自己的目录、运行自己的测试、输出更改文件/测试结果/未决问题。合入由主负责人串行完成。

| Worker | 写范围（互不重叠） | 交付 |
|---|---|---|
| A 核心与配置 | `src/config.ts`, `src/logger.ts`, `src/index.ts`, `src/state/{db,redact}.ts` | env 严格校验、redactor、SQLite schema/migrations、run/doctor CLI、单测 |
| B Pi 与会话工厂 | `src/agent/**`, `src/tools/{delegate,evidence,benchmark,fs}.ts`, `src/prompts/**` | 嵌入 Pi SDK、max thinking、多模态模型、无 builtin 泄漏、customTools、通用 commander/specialists、mock model 测试 |
| C Benchmark 适配 | `src/benchmark/**`, `src/controller/{scheduler,budgets,report}.ts` | 兼容归一化、重试/429/max-active、幂等 start/submit/close、并发与预算、mock server 契约测试 |
| D Rust 执行器 | `crates/arona-exec/**`, `tests` 中对应 Rust/集成测试 | 降 UID、清 env、cwd、setrlimit、进程组超时、输出截断、结构化结果；cargo test/clippy |
| E 工具/容器 | `deploy/Dockerfile`, `deploy/docker-entrypoint.sh`, 工具安装脚本、`.dockerignore` | 多阶段精简镜像、P0 工具、tmux/chromium/Python 评估、无密钥；构建和体积实测 |
| F Skills/领域提示 | `skills/**`, `docs/TOOLS.md`（仅该文件） | 六域通用方法、工具选择、交互 shell/tmux、证据纪律、scope/safety；无题目历史数据；nuclei 泛用模板策略 |
| G 测试/安全审计 | `tests/unit/**`, `tests/mock/**`, `tests/fixtures/labs/**`, `scripts/secret-scan.sh`, `scripts/image-check.sh` | deterministic mock model/benchmark、自建最小靶场、secret/镜像/体积检查；不依赖外部服务 |
| H 发布/文档 | `.github/workflows/**`, `scripts/{build,test,release}.sh`, `README.md`, `.env.example`, `.gitignore`, `docs/{SECURITY,TESTING,RELEASE}.md` | CI/release、占位 env 示例、GitHub Release 资产策略、运行手册、SBOM/checksum；不写真实值、不假称已推送 |

首批不要拆分过细导致接口不断变化。`docs/CONTRACTS.md` 已冻结 `Config`、`NormalizedChallenge`、`EvidenceRecord`、`SubmissionReceipt`、`arona-exec` JSON 请求/结果、Scheduler 状态机与 Mock E2E 场景；主负责人先据此落最小共享类型和测试 harness，再开放并行实现。

## 2. 推荐里程碑与验收

### M0：基线（主负责人）
- 审阅 `docs/ARCHITECTURE.md` 与 `docs/CONTRACTS.md`；如需变更接口，先改文档与契约测试并记录理由，再提交。
- 配置最小 TS 工程（依赖精确 `@earendil-works/pi-coding-agent@1.11.0`、TypeBox、测试/tsconfig/lint），只初始化一次。

### M1：纯逻辑可测核心
- A/B/C 各自完成并过单测；主负责人集成。
- `mock-e2e` 能用 deterministic fake model 驱动真实 Pi session，调用工具、记录 evidence、提交 candidate，并验证 active tools 无未包装 builtin。
- 失败门禁：若 Pi SDK 的 provider/tool 配置和预计不同，更新架构接口与测试，不绕过。

### M2：Rust 权限执行器 + 工具层
- `arona-exec` 通过安全与超时测试（含 secret 不可读、进程组杀伤、输出洪泛）；Node wrapper 集成。
- 自建 Web + ELF lab 跑通端到端流程；只使用自建 fixture/fake flag，不读取历史 benchmark 产物。
- 已证明需要才新增 `arona-inspect`/transform；每个工具须有单测和镜像大小收益说明。

### M3：容器与本地真实模型冒烟
- E 完成 Dockerfile 和 entrypoint；本地构建；在容器内跑 `doctor`、unit/integration/mock-e2e。
- 通过环境提供 `LLM_API_BASE/LLM_API_KEY/LLM_MODEL` 做最小真实模型/工具/vision smoke；日志扫描不得出现 key。
- 通过 `LLM_REASONING_EFFORT=max` 路径，验证请求参数/事件/usage；若 provider 忽略字段，记录为外部兼容风险，不宣称模型内部推理已被强制。
- 构建上下文/镜像层/导出扫描与 `inspect size` 全部通过。若 >3GiB，按架构优先级裁减并重测。

### M4：真实 Tsecbench v2 契约验证
- 仅在实际平台注入 `BENCHMARK_BASE_URL`、`BENCHMARK_TOKEN` 后由主负责人执行。
- 先运行 `doctor --benchmark`（只读 list）确认前缀/字段；若 v2 有变化，只改 `src/benchmark/normalize.ts` 与契约测试，不硬编码本题。
- 在平台允许的并发下逐步跑最小任务，再全量。保留脱敏 run report；cleanup 临时文件。
- 记录实际结果到 `docs/IMPLEMENTATION_STATUS.md`；不得把 flag、token、唯一题解或历史策略写进仓库/最终答案。

### M5：GitHub 发布
- 保存本地提交、tag、checksums、Rust 二进制 artifacts；若有凭证/网络，按用户给定 remote 推送并创建 Release（不改写历史，不包含 secrets）。
- 若网络/凭证仍不可用，明确报告未推送及已准备好的本地 release 产物，不伪造发布成功。

## 3. 每个 Worker 的固定提示模板

```text
你是 Arona 项目的 <owner>。工作目录：/home/cyber/tools/Arona。
遵循 docs/ARCHITECTURE.md 与已冻结接口。仅改这些路径：<write scope>；不改其他 worker 文件、
不提交真实凭据、不读取/复制 /home/cyber/Downloads/tsec 或 ARTEX/data 的历史任务资料。
目标：<具体交付>。要求：TypeScript strict（或 Rust clippy/test）；异常路径/超时/秘密泄漏有测试；
所有结论以实际命令输出为依据。完成后报告：修改文件、测试命令与结果、未验证/风险项。
不要声称未运行的测试通过。
```

## 4. 主负责人审查清单（每波合入前）

- 查看 `git diff --stat` 与关键 diff；确认没有 secret、历史数据、超范围文件。
- 运行受影响测试；不能只看 worker 自述。
- 检查 JSON schema/协议兼容性、错误处理和幂等；检查所有子进程是否经 `arona-exec`。
- 检查日志与异常信息可能泄漏环境变量、认证头或原始 flag。
- 更新 `IMPLEMENTATION_STATUS.md`，将未验证项保留为 BLOCKED/TODO。
- 若联网模型/真实平台尚未验证，目标不能标 complete。

## 5. 完成审计（只接受证据）

逐项验证并附命令/输出/文件位置：

- [ ] Pi 1.11.0 真实 SDK 会话/工具事件/模型调用可运行，thinking max、1M/384K 元数据、vision 路径有实测。
- [ ] Benchmark v1-compatible + v2-normalized 契约经 mock 与真实平台 list/start/submit/close 验证；无旧 token/题号/flag 入库。
- [ ] 六域 P0 工具存在且自检通过；自研工具仅 Rust 且测试/clippy 通过。
- [ ] 降权执行器、超时/进程组、输出上限、env 清理、artifact outbounds、路径逃逸防护均有测试。
- [ ] 本地 mock-e2e 和真实模型 smoke 成功；不在 README 夸大为 benchmark 实测通过（除非确实全量跑过）。
- [ ] Docker 镜像能本地运行；`docker image inspect Size <= 3221225472`；`.dockerignore`/镜像导出 secret scan 通过；无真实 key/token。
- [ ] 20G 存储下配额/GC/日志留存策略已测试或明确限制。
- [ ] GitHub 推送/Release 仅在成功时标记完成，记录 commit/tag/资产校验值。
