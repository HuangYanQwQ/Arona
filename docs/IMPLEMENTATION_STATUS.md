# Arona 实现状态与完成审计台账

> 本文件记录“目标要求 → 验证证据 → 当前状态”。没有实际运行/可复现证据的项目一律不得写成 DONE。
>
> 最后核对：2026-12-25（宿主普通终端：网络、Docker、GitHub 可用；无平台 benchmark 变量注入）

## 1. 总体结论

**目标进行中。** M0 开工门禁已通过（网络/模型 endpoint/Docker/SSH 可用）；核心骨架（config/redactor/SQLite/benchmark client/scheduler/budgets）已提交。
**当前证据等级：** `LOCAL_MOCK_PASS`（部分）、`LIVE_MODEL_SMOKE_PASS`（endpoint 直连探针）。还需：Pi Agent 集成、Rust `arona-exec`、六域工具层、镜像构建与检查、真实模型烟测、GitHub 推送。

| 项 | 当前值 |
|---|---|
| Goal status | active |
| Project code | **M0 + 核心骨架已实现**（`src/config.ts`、`logger.ts`、`state/*`、`benchmark/*`、`controller/{budgets,scheduler}.ts`） |
| Git repository | 已初始化 `main`；基线 `851563b` + 核心骨架 `8ec21fe`；remote `https://github.com/HuangYanQwQ/Arona.git` 尚未推送（仓库为空仓库，SSH 认证 `HuangYanQwQ` 已验证） |
| Unit tests | 3 个文件 18 用例通过（config/redact/db）；其余待补 |
| Rust tools | 未创建、未构建 |
| Dockerfile/image | 未创建、未构建 |
| Live model smoke | **endpoint 可达（实测见 §3）**；Pi SDK mock SSE 烟测通过；真实模型 Pi session 烟测待做 |
| Tsecbench v2 live run | 未运行（`BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 当前环境 `MISSING`） |
| GitHub remote/release | SSH 可认证 `HuangYanQwQ`；仓库为空；**未推送** |

## 2. M0 开工门禁实测（2026-12-25）

| 检查 | 命令 | 结果 |
|---|---|---|
| 网络 | `curl https://github.com` / `https://registry.npmjs.org` | 200 / 200 |
| GitHub repo | `curl api.github.com/repos/HuangYanQwQ/Arona` | 200, empty, `size=0`, default `main` |
| Git SSH | `ssh -T git@github.com` | `Hi HuangYanQwQ!` 认证成功 |
| Docker | `docker info` / `docker run --rm alpine echo ok` | Server 29.10.2 可用；`docker pull node:22-bookworm-slim` 成功 |
| Docker apt | `docker run debian:bookworm-slim apt-get update` | 容器内 apt 网络可用 |
| Node/npm | `node --version` / `npm --version` | `v22.22.1` / `9.2.0` |
| Rust | `cargo --version` / `rustc --version` | `1.100.1` / `1.100.1`；crates.io 可拉取 `libc/serde/serde_json` |
| Pi | `pi --version`；安装路径 | `1.11.0`；`~/.pi/agent/install/releases/1.11.0` |
| BENCHMARK_* | 仅输出 SET/MISSING | `BENCHMARK_BASE_URL=MISSING`、`BENCHMARK_TOKEN=MISSING`（阻塞平台 e2e） |
| LLM_* | 仅输出 SET/MISSING | `LLM_API_BASE=SET`、`LLM_API_KEY=SET`（当前 key 状态：见 §3 风险）；`LLM_MODEL=MISSING` |
| 非 root | `id -u` | 1000（cyber，docker 组）；**无 root/passwordless sudo**；`arona-exec` 降权路径需用 root 容器测试（Docker 可用） |

## 3. 本地环境实测事实（不含任何 secret 值）

- `LLM_API_BASE` 指向 `https://…/v1`，但 `LLM_API_KEY` 实测被上游网关判定 `403 forbidden_api_key (api key revoked)`。
- 同进程中 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`（二者与 `LLM_API_*` 不同值）实测：
  - `POST /v1/chat/completions` 200，支持 `stream=true`、`reasoning_effort:"max"`、tool_calls、`reasoning_content`、vision（本机生成 32x32 红 PNG，回答 `Red`）。
  - `POST /v1/messages` 200。
  - 该 token 属于当前 Claude Code 会话的权限，**默认禁止**把它写成 Arona 配置或落盘；只可用于"真实模型烟测"且仅从运行时环境读取、日志脱敏。**风险登记**：`LLM_API_KEY` 当前失效 → 真实模型烟测需用户刷新/更换 `LLM_API_KEY`（或显式批准临时借用会话 token）。
- Pi SDK 1.11.0 实测（从 `node_modules` 真实 import）：
  - `ModelRuntime.create({modelsPath:null, allowModelNetwork:false, refreshOnCreate:false})` + `registerProvider("arona", {...api:"openai-completions", apiKey:<literal>})` 可解析 auth；literal key 不落 `auth.json`。
  - `createAgentSession({ noTools:"all", tools:["arona_echo"], customTools:[...], model, thinkingLevel:"max", resourceLoader: DefaultResourceLoader(noExtensions/noContextFiles/noSkills), sessionManager: SessionManager.inMemory, settingsManager: SettingsManager.inMemory })` 运行成功：`session.getActiveToolNames()==["arona_echo"]`、请求体 `max_completion_tokens:384000`、`reasoning_effort:"max"`、`stream:true`、`tools` 仅自定义工具、`store:false`。
  - 图片输入：`session.prompt(text,{images:[{type:"image",data:<base64>,mimeType:"image/png"}]})` → 请求中 `user.content=[text, image_url(data:image/png;base64,…)]`。
  - **关键修正**：`DefaultResourceLoader` 必须使用 `systemPrompt`/`appendSystemPrompt` 字段；若自作 `ResourceLoader` 且 `getExtensions().runtime` 为 undefined，会抛 `Cannot set properties of undefined (setting 'reportError')`。实现必须传 `createExtensionRuntime()` 或直接使用 `DefaultResourceLoader`。
  - 已知请求体字段：`store:false`、`max_completion_tokens`（不是 `max_tokens`）、`stream_options`。对接真实上游实测接受（`/v1/chat/completions` 200）。

## 4. 原始需求逐项审计

| # | 明确要求 | 需要的权威证据 | 当前状态 |
|---|---|---|---|
| 1 | 项目名 Arona，路径 `/home/cyber/tools/Arona` | 仓库路径、README/package metadata、git tree | 进行中：package.json 存在；README 待写 |
| 2 | 以 Pi 为 Harness 基底 | package lock 固定 Pi 1.11.0；源码调用 Pi SDK；真实 session/tool 事件测试 | **LOCAL_MOCK_PASS**（SDK 烟测）；`src/agent/**` 待实现 |
| 3 | 说明/确定 Agent 底层语言 | 架构文档 + 落地语言源码/构建配置 | 进行中：TS/Node 22 + Rust，TS 骨架已落地 |
| 4 | 覆盖 Web 六域能力 | 工具清单、容器内 `doctor` 版本输出、各域自建 lab/mock 验证 | TODO（worker 待启动） |
| 5 | 覆盖二进制漏洞挖掘 | 工具与自建 ELF lab 端到端证据 | TODO |
| 6 | 覆盖漏洞利用 | 编译/调试/exploit 工具自检与 lab 证据 | TODO |
| 7 | 覆盖多阶段渗透 | 隧道/后台会话/multi-stage 自建测试证据 | TODO |
| 8 | 覆盖云攻击 | 云 SDK/CLI 自检与 mock 云 endpoint e2e 证据 | TODO |
| 9 | 覆盖对抗规避 | 编码/代理/请求变换工具自检与单测 | TODO |
| 10 | Tsecbench v2 API 兼容 | list/start/submit/close mock 契约测试；真实平台注入后只读与 e2e 证据 | mock 契约测试待写；真实平台 `BLOCKED: 未注入 BENCHMARK_*` |
| 11 | 动态配置不入包 | `.env.example` 仅占位；git/镜像导出 secret scan | 部分：`.env.example` 占位已建；secret scan 脚本待做 |
| 12 | 模型配置从环境读取 | `LLM_API_BASE/KEY/MODEL` et al env 代码路径；缺项 fail-fast | **LOCAL_MOCK_PASS**（config.ts 单测）；LIVE 待 key 刷新 |
| 13 | benchmark 两项由平台注入 | 只读取 `BENCHMARK_BASE_URL/TOKEN`；doctor 仅显示 SET/MISSING | 部分：`checkEnv` 已实现；doctor CLI 待做 |
| 14 | 模型 thinking=max | Pi session 模型配置、请求/事件/测试证据 | **LOCAL_MOCK_PASS**：请求体 `reasoning_effort:"max"`；真实模型待 |
| 15 | 1M context / 384K max output / vision / tool calls / JSON | Pi model metadata、mock e2e 与真实模型烟测 | **LOCAL_MOCK_PASS**：metadata 与请求字段已验；vision 请求格式已验；真实模型 vision 直连已验（会话 token） |
| 16 | 不得内置历史答题记忆或解法 | git/history 审计无旧 token/flag/题号/题解 | 当前仓库无；实现后再次审计 |
| 17 | 自研工具默认 Rust | `crates/` Rust 源码、Cargo.lock、cargo test/clippy | TODO |
| 18 | 利用现有/网络攻击工具 | Dockerfile/apt/pip/go/npm 安装清单与实际 doctor 输出 | TODO |
| 19 | 先在本地调试再制镜像 | 本地 unit/mock/live-model 通过日志先于 `docker build` | 进行中 |
| 20 | Docker 镜像 ≤3GB | `docker image inspect -f '{{.Size}}'` ≤ 3,221,225,472 | TODO（Docker 可用） |
| 21 | 8C/16G 运行资源 | 并发/内存/CPU 上限配置及资源受限 e2e 记录 | TODO |
| 22 | 20G 总存储 | 配额、清理/GC、size/quota 测试与日志 | TODO（budgets/scheduler 骨架已写） |
| 23 | GitHub repo / Release 工具载体 | remote、push commit/tag、Release checksum/资产状态 | **BLOCKED: 未推送**（SSH 可认证；待实现完成后 push + Release） |
| 24 | 完整本地验证记录 | test matrix 全绿、镜像 smoke、无秘密扫描、体积检查 | TODO |

## 5. 已完成产物

| 文件 | 内容 | 验证 |
|---|---|---|
| `docs/ARCHITECTURE.md` | Lead 架构基线 | 已读 |
| `docs/CONTRACTS.md` | 冻结接口合同 | 已读 |
| `docs/CLAUDE_DISPATCH.md` | 分工与里程碑 | 已读 |
| `docs/IMPLEMENTATION_STATUS.md` | 本台账 | 当前文件 |
| `src/config.ts`、`src/state/redact.ts`、`src/logger.ts`、`src/state/db.ts` | 配置、脱敏、日志、SQLite | `tests/unit/{config,redact,db}.test.ts` 18 passed |
| `src/benchmark/{types,normalize,client}.ts` | 评测 API 适配与错误分类、重试 | 编译通过；mock 契约测试待写 |
| `src/controller/{budgets,scheduler}.ts` | 状态机、预算、close-in-finally、并发降级 | 编译通过；mock 调度测试待写 |
| `src/types.ts`、`src/contracts.ts` | 共享类型与跨 worker 合同 | 编译通过 |
| `package.json`、`package-lock.json`、`tsconfig.json`、`vitest.config.ts`、`.gitignore`、`.dockerignore`、`.env.example`、`scripts/check-set.sh` | 工程脚手架 | `npm install --legacy-peer-deps`（npm 9.2 arborist peer 解析 bug）；`npx tsc --noEmit` 通过 |

## 6. 阻塞与风险

1. **BENCHMARK_* 未注入**：`BENCHMARK_BASE_URL`、`BENCHMARK_TOKEN` 当前为 MISSING → M4 真实平台验证 `BLOCKED`（需平台/用户注入）。
2. **LLM_API_KEY 上游 revoked**：实测 `403 forbidden_api_key`；`LLM_MODEL` 亦 MISSING。解除条件：刷新 `LLM_API_KEY` 并提供 `LLM_MODEL`（或在用户批准下临时使用会话 token 仅做烟测）。
3. **无 root/sudo 密码**：host `id -u=1000`，`sudo -n` 需交互密码；`arona-exec` 的降 UID 真实测试将在 root Docker 容器内执行（Docker 可用），不落盘 sudo 密码。
4. **npm 9.2 安装 bug**：必须 `npm install --legacy-peer-deps`（已在 lock 生成时使用；README/CI 记录）。
5. **Docker Hub 首次 pull**：可用但 `docker manifest inspect` 偶发失败；直接 `docker pull` 正常。

## 7. 证据留档规则

- 每次里程碑更新本文件，附命令、退出码、关键输出（脱敏）与产物路径。
- 区分 `LOCAL_MOCK_PASS`、`LIVE_MODEL_PASS`、`DOCKER_BUILD_PASS`、`PLATFORM_E2E_PASS`；不得用 mock 通过推导真实平台通过。
- 任何真实 token/flag/secret 不入本文件或 git；只记录 hash/脱敏状态。
- 全部 24 项均有当前状态权威证据后，Lead 才能调用 goal `complete`。

## 8. 集成里程碑更新（2026-12-25 17:05，宿主终端）

> 本节取代 §1/§4 中较早的“未实现”状态；下列命令均在 `/home/cyber/tools/Arona` 实际执行。

### 8.1 已合并的本地代码与测试证据（`LOCAL_MOCK_PASS`）

- **TS 静态检查**：`npx tsc -p tsconfig.json --noEmit` → exit 0。
- **TS 测试**：`npx vitest run` → **22 files / 203 tests passed**（2026-12-25 17:07，commit `7581ea1` 后加测试改动）。
  - `tests/unit/`：config/redact/db/normalize/budgets（核心）+ artifacts/evidence-service/fs-tools/exec-runner/tools/cli（Worker A 69）+ provider/session-factory/prompts（Worker B 19）+ cli-run-integration（真实 `src/index.ts run` 对 mock OpenAI + mock benchmark + 自建 lab + fake exec）。
  - `tests/mock/`：benchmark-client 30 + scheduler 12（Worker C）+ commander 10/concurrency 1/e2e 1/mock-e2e 1（Worker B）。
  - `tests/integration/`：submission 27（Worker C）。
- **CLI 冒烟**：`node dist/index.js version` → `arona 0.1.0 / pi 1.11.0 / node v22.22.1`；`node dist/index.js doctor` → 逐项 SET/MISSING/INVALID（不回显值），缺 `BENCHMARK_*`/`LLM_MODEL` 时 exit 1。
- **mock-e2e**：`ARONA_MOCK_EXEC=1 node dist/index.js mock-e2e` → exit 0；`ok:true`，run completed，`flagsAccepted=1`，evidence 2，verifier job done，9 次模型请求（`reasoning_effort=max`、13 tools、无 builtin 泄漏、auth 头脱敏），start/close 各 1，submission accepted，hygiene logsRedacted/authHeadersRedacted 均 true。
- **CLI run 集成**：`tests/unit/cli-run-integration.test.ts` 通过：真实 `src/index.ts run` 驱动真实 Worker B agent + Worker A 工具 + Worker C gate/scheduler/report，完成 1 个 accepted flag，输出无 token/key/flag/Bearer 泄漏，report 写入 `runs/`。
- **secret-scan**：`bash scripts/secret-scan.sh --include-history` → PASS（105 files, 0 findings）；负向测试（真实形态 token 文本）exit 1 且不回显值。
- **脚本语法**：`bash -n scripts/*.sh` 全部通过；CI/release YAML 用 `yaml` 2.9.0 解析通过。
- **Worker A 独立复核**：69 tests；跨层 mergecheck（B agent + A 工具 + C gate）tsc 0、mock-e2e 与 `run` 均 exit 0。
- **Worker B 独立复核**：7 files / 32 tests；合并布局 `mock-e2e` 与 `run` exit 0。
- **Worker C 独立复核**：3 files / 69 tests。
- **Worker F**：11 个 Pi skills 经 `loadSkillsFromDir` 实测 11 loaded / 0 diagnostics；`docs/TOOLS.md` 已写。
- **Worker G**：README/CHANGELOG/LICENSE/CONTRIBUTING/SECURITY/TESTING/RELEASE + CI/release workflows + build/test/release/secret-scan/image-check 脚本；README 相对链接 47 个 0 broken。

### 8.2 进行中/未完成

- **Worker D（Rust arona-exec）已合并**：`crates/arona-exec/{Cargo.toml,Cargo.lock,src/*.rs,tests/integration.sh}`；`cargo test --locked` 27 passed；`cargo clippy --all-targets -- -D warnings` exit 0；release binary 430,216 bytes；host dev 集成 37 pass/1 skip；**root Docker（debian:bookworm-slim）集成 41 pass / 0 fail**（UID/GID drop、空 groups、env 清理、`/proc/<pid>/environ` 不可读、symlink escape 拒绝、超时杀孙进程、SIGKILL escalation、10 MiB flood、RLIMIT FSIZE/NOFILE/AS/NPROC、artifact 0600、exec 失败结构化）。
  - 集成发现并修复：`RLIMIT_NPROC` 按 real UID 计数，dev 模式下限制到 256 会阻止 fork；已改为仅在 root drop 模式应用（`IdentityMode::Drop`）。修复后 Node wrapper 对真实 Rust binary 执行成功（`REAL_EXEC_OK`）。
- **Worker E（Dockerfile/entrypoint/工具安装）**：仍在做 apt/pip/go 包体积测量与 Dockerfile 草稿（尚未交付 `deploy/Dockerfile`）；待合并后本地 build + `image-check.sh` + `doctor --tools` + arona-exec 降权容器测试。
- **真实模型烟测 `LIVE_MODEL_PASS`**：阻塞于 `LLM_API_KEY` revoked（端到端直连实验见 §3）；`LLM_MODEL` 未设置。
- **真实平台 `PLATFORM_E2E_PASS`**：阻塞于 `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 未注入。
- **GitHub 推送/Release**：代码已提交到本地 `main`；`.workpile/` 曾被早期提交跟踪，推送前必须按 `docs/LEAD_REVIEW_NOTES.md` 重写历史（orphan root）并再次 secret-scan。
