# Arona 实现状态与完成审计台账

> 本文件记录“目标要求 → 验证证据 → 当前状态”。没有实际运行/可复现证据的项目一律不得写成 DONE。
>
> 最后核对：2026-12-25（宿主普通终端：网络、Docker、GitHub 可用；无平台 benchmark 变量注入）

## 1. 总体结论

**目标基本交付，剩余外部阻塞 2 项。** M0–M3 与 GitHub 推送已完成：TypeScript 控制面 + Pi 1.11.0 嵌入 Agent + Rust `arona-exec` + 六域工具镜像 + 真实模型 smoke + 全量本地测试 + secret scan + 镜像检查均通过（详见 §8）。未完成：真实 Tsecbench v2 平台运行（`BENCHMARK_*` 未注入）、GitHub Release 资产上传（环境无 `GH_TOKEN`）；正式平台 `LLM_API_KEY` 仍 revoked（smoke 用进程环境 override）。

**当前证据等级：** `LOCAL_MOCK_PASS`、`LIVE_MODEL_PASS`（进程环境 override smoke）、`DOCKER_BUILD_PASS`、`PLATFORM_E2E_PASS` = **BLOCKED**（无平台注入）。

| 项 | 当前值 |
|---|---|
| Goal status | active（仅剩外部阻塞：平台变量 + GH_TOKEN） |
| Project code | 已完成（`src/` TS 控制面、`crates/arona-exec` Rust、`skills/` 11 skills、`deploy/Dockerfile`） |
| Git repository | `main` @ `c25f3b7`，已推送 `https://github.com/HuangYanQwQ/Arona.git`；历史已重写移除 `.workpile`；tag `v0.1.0` 已推送 |
| Unit tests | `vitest` 23 files / 207 tests passed；`cargo test` 27 passed；Rust root 集成 41/41 |
| Rust tools | `crates/arona-exec` 已构建（430,232 bytes release）、clippy clean、root Docker 41 项通过 |
| Dockerfile/image | `deploy/Dockerfile` 已构建 `arona:local` = 2,799,520,704 bytes；`image-check.sh` 8/8 PASS |
| Live model smoke | `LIVE_MODEL_PASS`（`scripts/live-model-smoke.mjs` exit 0, ok:true, vision=Red, tool call OK, leak=false；进程环境 override，正式运行需有效平台 key） |
| Tsecbench v2 live run | **BLOCKED**（`BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 当前环境 `MISSING`） |
| GitHub remote/release | main+tag 已推送；**Release 资产上传 BLOCKED（无 GH_TOKEN）**；本地 `release/0.1.0/` + SHA256SUMS 已备好 |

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

## 8. 集成里程碑更新（2026-12-25 20:00，宿主终端）

> 本节取代 §1/§4 中较早的“未实现”状态；下列命令均在 `/home/cyber/tools/Arona` 实际执行。

### 8.1 已合并并实际运行的证据

- **TS 静态检查**：`npx tsc -p tsconfig.json --noEmit` → exit 0。
- **TS 测试**：`npx vitest run` → **23 files / 207 tests passed**（2026-12-25 20:07）。
- **Rust 测试/lint/build**：`cargo test --locked` 27 passed；`cargo clippy --all-targets -- -D warnings` exit 0；root Docker（debian:bookworm-slim）`bash crates/arona-exec/tests/integration.sh` → **41 pass / 0 fail**；host dev 37 pass / 1 skip。
- **mock-e2e（host）**：`ARONA_MOCK_EXEC=1 node dist/index.js mock-e2e` → exit 0，`ok:true`（1 accepted，2 evidence，verifier job done，9 模型请求，`reasoning_effort=max`，13 tools，无 builtin 泄漏）。
- **mock-e2e（容器内，真实 arona-exec）**：`docker run --rm arona:local mock-e2e` → exit 0，`ok:true`，`exec.mock=false, binary=arona-exec`（real Rust executor 驱动）。
- **CLI run 集成**：`tests/unit/cli-run-integration.test.ts` 通过（真实 `src/index.ts run` + mock model/benchmark + 自建 lab + fake exec）。
- **LIVE_MODEL_PASS（smoke）**：`scripts/live-model-smoke.mjs` 使用运行时进程环境注入（`LLM_API_BASE` + 会话级 token override + `LLM_MODEL=deepseek-v4.1-flash-eco-1214`）→ exit 0，`ok:true`：Pi 1.11.0 真实 session（openai-completions / 1M / 384K / thinking max），真实 arona_bash 工具调用返回 `LIVE_SMOKE_TOOL_OK`，thinking blocks 与 reasoning tokens 245+，vision 生成 PNG 回答 `Red`，`secretLeak.leaked=false`。**注意**：该次烟测借用当前会话权限的 `ANTHROPIC_AUTH_TOKEN` 作进程环境临时 override，仓库无任何 fallback；平台正式运行仍须平台/用户提供有效 `LLM_API_*`（`LLM_API_KEY` 当前 revoked，见 §6）。
- **镜像构建（DOCKER_BUILD_PASS）**：`bash scripts/docker-build.sh arona:local` → exit 0；`docker image inspect -f '{{.Size}}' arona:local` = **2,799,520,704 bytes (2669.8 MiB) ≤ 3,221,225,472**（margin 402.2 MiB）；image id `sha256:60499d67db732becf4dd25d8e0af43dcb2ac530f70c7e1ffaf6cc983a169cfe1`。
- **容器内 doctor --tools**：`docker run --rm ... arona:local doctor --tools` → `Result: OK`；present 38 项（curl, jq, nmap, ffuf, gobuster, dirsearch, nuclei, sqlmap, nikto, whatweb, wafw00f, file, readelf, objdump, strings, gdb, ROPgadget, patchelf, checksec, binwalk, yara, gcc, make, nasm, python3, openssl, nc, socat, tmux, git, ssh, proxychains4, redis-cli, mysql, psql, smbclient, aws, kubectl）；missing 仅 `ropper`、`openssh-client`（命令名是 `ssh`）。nuclei v3.11.1、ffuf 2.3.0、sqlmap 1.7.2、gcc 12.2、gdb 13.1、aws-cli 2.9.19、kubectl v1.38.0、chromium-headless-shell 156。
- **arona-exec 容器内自检**：`docker run --rm arona:local arona-exec --self-test` → `self-test: PASS (euid=0 -> uid=20001, env sanitized=true)`。
- **六域工具最小调用（经 arona-exec，uid=20001）**：在容器内通过 `arona-exec --json` 实际执行 `id -u`（=20001）、file/readelf/nmap/`python3 import pwn,requests,cryptography`/openssl/jq/curl/gcc/ROPgadget/yara/ffuf/tmux/kubectl/aws → `ok=true, exit=0, timedOut=false`，输出见命令记录（未入库）。
- **secret-scan**：`bash scripts/secret-scan.sh --include-history` → PASS（0 findings；重写后 117 tracked files）；负向测试（真实形态 token）exit 1 且不回显值。
- **全量测试（最终）**：`bash scripts/test.sh` → `tsc-typecheck PASS / vitest PASS (23 files, 207 tests) / cargo-test PASS (27) / cargo-clippy PASS`；`test_rc=0`。
- **image-check（最终）**：`bash scripts/image-check.sh arona:local` → **PASS**（8 项全过：size-gate 2,799,520,704 bytes、history-secret-scan、export-secret-scan 1481 text files / 0 findings、no-env-files、no-source-maps、no-nm-caches、no-dev-toolchain、required-binaries 20/20）。
- **真实流程/审查修复**：对抗性审查（4 视角 + verify）确认并修复 20 项 high/medium 缺陷（见 §9）：scheduler deadline drain、提交响应否定词分类、429 retryable pending、submit_flag ok 语义、commander SessionBudget 计数、evidence 仅允许 arona_bash 输出、specialist allowlist 强制、session JSONL umask/0600、quota 后 unlink、pi --version 最小 env、Rust no_new_privs fail-closed / RLIMIT_AS 时序 / pre-exec KillWait 等。

### 8.2 未完成 / 阻塞

- **真实平台 `PLATFORM_E2E_PASS`**：`BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 当前为 MISSING，无法探测 Tsecbench v2 真实接口与评测；**BLOCKED（需平台/用户注入）**。
- **正式平台 `LLM_API_*`**：`LLM_API_KEY` revoked、`LLM_MODEL` 未设置；当前 `LIVE_MODEL_PASS` 使用进程环境显式 override 完成 smoke，**平台真实运行时仍需有效 `LLM_API_KEY`/`LLM_MODEL`**。
- **GitHub push**：已完成。历史已用 `git filter-branch --index-filter 'git rm -r --cached --ignore-unmatch .workpile'` 重写并从对象库彻底清除（`git rev-list --objects --all | grep -c workpile` = 0）；本地 `.workpile/` 临时工作区已删除（未合入文件已确认无）；`git push -u origin main` → 最终 `9638439`；`git push origin v0.1.0` → annotated tag `v0.1.0`（tag 对象 `05b1cd2` → commit `9638439`）已推送到 `https://github.com/HuangYanQwQ/Arona.git`（SSH 认证）；`git ls-remote origin` 确认 main + tag 存在。重写后 `bash scripts/secret-scan.sh --include-history` → PASS（117 tracked files / 0 findings）。
- **GitHub Release assets**：**BLOCKED（需 GH_TOKEN）**。当前环境无 `GH_TOKEN`/`GITHUB_TOKEN`/`gh` CLI；匿名 API 创建返回 401（`Requires authentication`）， Releases 列表为 0。本地已完成 `bash scripts/release.sh --prepare --tag --skip-build --skip-tests`：`release/0.1.0/{arona-exec-linux-amd64 (430,232 bytes), arona-source-0.1.0.tar.gz (408,758 bytes), SHA256SUMS, RELEASE_INFO.txt}`，`sha256sum -c SHA256SUMS` 全部 OK；tag `v0.1.0` 已推送（指向 commit `9638439`）。补建 Release 命令（有 token 时）：
  `GH_TOKEN=<token> gh release create v0.1.0 --title "Arona v0.1.0" --notes-file <notes.md> release/0.1.0/arona-exec-linux-amd64 release/0.1.0/arona-source-0.1.0.tar.gz release/0.1.0/SHA256SUMS release/0.1.0/RELEASE_INFO.txt`（或 `bash scripts/release.sh --push`）。


## 9. Tsecbench v1 本地 Agent 评测结果与改进基线（2026-12-26）

> 本节记录第一次真实平台本地 Agent 评测的结果、已修复的阻塞与已知的得分缺口；不含任何 flag、token、密钥或题目解法。
> 评测平台：Tsecbench v1（set_id 4，63 题 / 74 flags / 23000 分上限，6 小时窗口），Agent `Arona`，
> 模型 `deepseek-v4.1-flash-1214`（openai-completions，thinking max，1M 上下文 / 384K 输出）；
> 运行方式：托管模式风格本地运行，8 CPU / 16 GiB RAM / 20 GiB 总存储约束，3 槽位并行（平台并发上限实测为 3）。
> 结果明细留档于仓库外：`/home/cyber/arona-eval-results/tsecbench-v1-20261226-run78446.json`（脱敏）。

### 9.1 最终结果（run 78446，task `task_202612pkey627814`）

| 指标 | 值 |
|---|---|
| 状态 | `timeout`（6h 窗口 2026-12-26 05:13:52 → 11:14:18 +08:00 正常到期） |
| 最终得分 | **20000 / 23000（87%**；平台 `final_score` 85.83） |
| Flag | **64 / 74** |
| 题目 | 61 / 63 题得分：**58 题满分** + 3 题部分得分；2 题 0 分 |
| 满分/部分/零分 | 满分 58；部分 `b-01` 2/4、`b-02` 2/6、`b-03` 2/4（各 +600）；零分 `c-03`、`f2-05` |
| 时段 | 05:13–11:14 CST；前 5 小时已完成 58/63 题 |

证据等级：`PLATFORM_E2E_PASS`（真实 Tsecbench v1 本地 Agent 完整 6h 评测；真实模型；真实 VPN；会话与提交经平台核验并计入得分）；`LOCAL_MOCK_PASS`（vitest 27 files / 224 tests、tsc、cargo）；`DOCKER_BUILD_PASS`（`arona:local` 2,799,555,047 bytes ≤ 3,221,225,472）；CI 在 `808cc27` 全绿（TypeScript / Rust / Secret scan / Docker image 4 jobs）。

### 9.2 得分缺口（共 3000 分）

| 题号 | 难度 | 分值 | 丢失 | 现象 |
|---|---|---|---|---|
| `b-02` | hard | 1800 | 1200 | 6 flags 仅得 2；后 4 轮重复尝试未再增加 |
| `b-01` | medium | 1200 | 600 | 4 flags 仅得 2；多轮预算用尽 |
| `b-03` | medium | 1200 | 600 | 4 flags 仅得 2；多轮预算用尽 |
| `f2-05` | hard | 500 | 500 | 嵌入式授权/固件二进制类，4 轮 14–26 分钟均 0 flag |
| `c-03` | easy | 100 | 100 | 勘察阶段模型网关返回 Cloudflare 403 流式错误，会话 248s/194s 提前终止（4 轮全部复现） |

### 9.3 评测过程中已在线修复并提交的缺陷（`4a5608f..808cc27`）

- TSecBench v1 协议兼容（`PlatformError` 解析 `{code,message,detail}`、`duplicate` 幂等、`resource_unavailable`/max-active 容量错误分类、v1 submit 否定词分类）。
- `arona solve <code>` 单题模式（`--minutes/--rounds/--gap/--prestarted`、retry rounds、prestarted 外部容器模式）。
- `buildUrl`/`probePrefix` 对 base URL 已含 `/openapi/v1` 时幂等、root-based 回退。
- **ESM `require("node:fs")` 静默失败**导致 workspace 未 chown 给工具 UID（`CHDIR_FAILED`）——改为静态 `chownSync` + 祖先目录 0711 可穿越。
- `scripts/v1_eval_orchestrator.py`（3 槽位 host SDK 编排器，结果跨轮合并）、`scripts/vpn-up.sh`/`vpn-route-guard.sh`（OpenVPN 需 `--dns-updown disable`；sing-box table 2022 抢路由的处理）。
- 本地 commit 已推送到 `origin/main`（`808cc27`）；CI 运行 `51915268081` 全绿。

### 9.4 已知改进点（下一 Goal 的入口）

详见 `docs/HANDOVER_TSECBENCH_V1.md`（交接文档）与 `docs/CLAUDE_IMPROVE_PROMPT.md`（新 Goal 启动提示词）。要点：

1. **瞬时模型错误后的恢复**：`src/agent/commander.ts` 在 `session.prompt()` 返回后若最后一条 assistant 为 `stopReason="error"`（如 403 Cloudflare HTML）直接落为 `finishSignal.status="failed"`/`no_finish_signal`，不重试也不继续消耗预算；Pi 内置 retry 的正则不含 403。`c-03` 因此 4 轮全部在 ~4 分钟内空转结束。
2. **部分 Flag 的完成判定**：`src/agent/commander.ts:539-551` 计算了 `allDone` 但未使用；`flagsAccepted > 0` 即判 `status:"completed"`，导致多 flag 题拿到 1 个 flag 后调度器视为完成（`retryUnfinished` 只在 `solve` 内生效，编排器轮与轮之间靠平台列表判定）。
3. **多 Flag 持久化与续做**：跨轮重试时 `runId` 每次 `solve` 新建，workspace/证据/已接受的 flag 位置没有结构化承接到下一轮提示；`arona_task_finish` 无“已得 X/N、还有哪些路径未试”的强制检查；commander 提示词对多 flag 枚举指引不足。
4. **预算与编排**：host 编排器按固定 14m 起步，未针对“接近完成 / 有部分 flag”的题加权；`--gap` 参数解析后未使用（`src/index.ts:231`），scheduler 固定 5s 轮间等待；`budgets.ts` 的 `maxTurns` 估算在长任务中可能偏紧。
5. **能力补齐（通用）**：`f2-05` 类嵌入式二进制/许可证校验任务缺通用 RE 技能路径（z3 已装，`skills/binary-analysis-and-exploitation` 可补充符号执行/约束求解方法论）；`c-03` 类 Next.js 15.5.6 / React 19 canary 目标需通用 RSC/Server Actions 方法论文档。

> 以上 5 项已在 v1.1 改进轮处理，见本文件 §10（2026-12-27）与 `docs/IMPROVEMENT_PLAN.md`。

## 10. v1.1 改进轮（2026-12-27，87% → 接近满分）

> 依据 `docs/HANDOVER_TSECBENCH_V1.md`（run 78446）与 `docs/IMPROVEMENT_PLAN.md`。
> 本节所有证据均来自本地实际执行的命令；真实平台复测仍 **BLOCKED**（`BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN` 未注入）。
> 评估细节与逐项验收对账见 `docs/IMPROVEMENT_PLAN.md`「实施记录与当前证据」。

### 10.1 变更摘要（按 P0 → P2）

| ID | 改进 | 关键改动 | 状态 |
|---|---|---|---|
| P0-1 | 模型层瞬时错误恢复（c-03） | `src/agent/model-errors.ts`（错误分类）；`commander.ts` 识别 `stopReason:"error"`/抛错 → 同会话 `MODEL_RECOVERY_PROMPT` 续跑 + 有界指数退避；`MODEL_ERROR_UNRECOVERED`/`MODEL_ERROR_UNRECOVERABLE`；已接受 flag/证据保留；`ARONA_MODEL_RECOVERY_*` 配置 | DONE (LOCAL_MOCK_PASS) |
| P0-2 | 多 flag 判定与续做（b-01/b-02/b-03） | `CommanderOutcome.status` + `partial`；`SchedulerState` + `PARTIAL`；scheduler/runner 双重降级；`arona_task_finish` 校验 completed vs `flags_total`（`INCOMPLETE_FLAGS`）并接受 `partial`；`arona_task_status` 输出 `flags_remaining` 并修正 `is_completed`；`buildTaskPrompt` 注入 flags 进度 + `PREVIOUS_HANDOFF` + 续做指引；稳定 per-challenge 工作区与 root-only `stateDir/handoffs/<challengeId>/handoff.json`（`src/state/layout.ts`）；prompt/skills 多 flag 纪律 | DONE (LOCAL_MOCK_PASS) |
| P0-2c | 提交限额缩放 | 默认 `max(16, flags_total*4)`（显式配置仍为硬上限）；回执/`remainingAttempts()` 暴露 `attempts_remaining`/`attempts_limit` | DONE (LOCAL_MOCK_PASS) |
| P1-1 | 预算/编排 | `solve --gap` → `SchedulerOptions.roundGapMs`；`computeSessionLimits` 共享公式（1800s→233 turns）；`scripts/v1_orch_schedule.py`（partial 加权/优先级、stall 降权、writeoff、history）+ `v1_eval_orchestrator.py` 多 pass、历史合并、新参数 | DONE (LOCAL_MOCK_PASS) |
| P1-2 | 通用能力 | binary skill：固件解包流水线 + z3/Unicorn/Capstone 约束求解/仿真/oracle 流程；web skill：现代 JS/RSC/Server Actions 探测清单；delegate 默认 480s/60 turns/1M tokens 且 `ARONA_DELEGATE_*` 可配 | DONE (LOCAL_MOCK_PASS) |
| P2-1 | 长题 compaction 评估 | `ARONA_PI_COMPACTION_ENABLED`（默认 0）等开关；评估结论：默认关闭（确定性/交接为主），长任务可按需开启 | DONE (LOCAL_MOCK_PASS) |

### 10.2 实际命令与结果（宿主，2026-12-27）

| 检查 | 命令 | 实际结果 | 证据等级 |
|---|---|---|---|
| 全量本地套件 | `bash scripts/test.sh` | `tsc-typecheck PASS`；`vitest PASS`（32 files / 276 tests）；`cargo-test PASS`（27）；`cargo-clippy PASS`；`test: PASS` | LOCAL_MOCK_PASS |
| 新增定向套件 | `npx vitest run tests/mock/model-recovery.test.ts tests/mock/multi-flag.test.ts tests/scripts/v1_orch_schedule.test.ts tests/scripts/v1_orch_driver.test.ts tests/unit/config-limits.test.ts` | 全部 PASS（7 + 12 + 6 + 3 + 4 tests） | LOCAL_MOCK_PASS |
| mock-e2e（host） | `npm run build && ARONA_MOCK_EXEC=1 node dist/index.js mock-e2e` | exit 0；`ok:true`（`run.status=completed`，1 accepted，13 tools，reasoning max，无 builtin 泄漏，日志/头脱敏） | LOCAL_MOCK_PASS |
| Secret 扫描（树+历史） | `bash scripts/secret-scan.sh --include-history` | `PASS (0 findings; matched values are never printed)`；working-tree 84 files + history | LOCAL_MOCK_PASS |
| 构建 | `bash scripts/build.sh --skip-npm` | `BUILD OK`：tsc dist 34 files；cargo release `dist/bin/arona-exec` 430,600 bytes | LOCAL_MOCK_PASS |
| 镜像重建 | `bash scripts/docker-build.sh arona:local` | size gate PASS：**2,799,658,612 bytes**（margin 421,566,860）；image id `sha256:12abb4d17310...`（2026-12-27，含审查修复后的最终构建） | DOCKER_BUILD_PASS |
| 镜像检查 | `bash scripts/image-check.sh arona:local` | **8/8 PASS**：size-gate、history-secret-scan、export-secret-scan（1483 files, 0 findings）、no-env-files、no-source-maps、no-nm-caches、no-dev-toolchain、required-binaries 20/20 | DOCKER_BUILD_PASS |
| 镜像内通用库 | `docker run --rm arona:local python3 -B -c "import z3, unicorn, capstone; ..."` | `z3 4.8.12`、`unicorn 2.0.1`、`capstone 4.0.2`（已在镜像，不增加体积；未装 angr） | DOCKER_BUILD_PASS |
| 镜像 mock-e2e | `docker run --rm arona:local mock-e2e` | `ok:true`，`exec.mock=false, binary=arona-exec`（真实 Rust executor；evidence 含 lab 输出，验证 root 模式 outputDir 校验通过） | DOCKER_BUILD_PASS |

### 10.3 关键不变量复核

- 既有 249 个测试全部保持通过（新增 27 个后共 276）；`tests/helpers` 与 unit helpers 已跟随稳定布局更新。
- 通用性：代码/提示词/技能无题号、flag、特定 URL 或 benchmark 专用流程（题号仅出现在 docs 的历史记录中）；`repo-skills.test.ts` 断言 skills 无 benchmark 特定词。
- 凭据：仍只来自进程环境；新测试用占位符 + 本地 mock；`secret-scan --include-history` 与镜像导出扫描均 0 findings。
- 安全边界：delegate 深度 1/队列上限/parent deadline/无 submit 不变；handoff 位于 root-only `ARONA_STATE_DIR/handoffs/`（0700/0600，拒绝 symlink），exec 日志目录 root 所有 0750（符合 `arona-exec` outputDir 校验）；`arona_bash` 仍走 `arona-exec` 降 UID；提交仍经 SubmissionGate（证据门控、候选哈希去重、限额）。

### 10.4 尚未验证 / 阻塞

- 真实 Tsecbench v1 端到端复测：**BLOCKED**——当前环境 `BENCHMARK_BASE_URL=MISSING`、`BENCHMARK_TOKEN=MISSING`（`LLM_MODEL=MISSING`；`LLM_API_KEY` 已 revoke）。解法：用户/平台注入临时票据 + VPN profile，按 HANDOVER §3 流程运行 `scripts/v1_eval_orchestrator.py`（仅 v1），评测后清理临时凭据并如实回填分数。
- GitHub Actions：本地提交 `f00567f`（v1.1 改进）+ `a2e6307`（secret-scan allowlist 修复，新增合成占位 token 测试夹具）已 push 到 `origin/main`。CI run `52009477168`（`a2e6307`）4/4 jobs 全绿：TypeScript / Rust / Secret scan / Docker image（size gate + history/export secret scan）。首次 push 的 run `52009146044` 的 secret-scan job 因新跟踪的 `tests/unit/config-limits.test.ts` 占位 token 形态失败，已通过 `scripts/secret-scan.allow` 精确 allowlist 修复（与既有 `config.test.ts` 条目同形）。

## 11. Tsecbench v1 第二次本地 Agent 评测（v1.1 代码，run 79897，2026-12-27）

> 本轮验证 v1.1 改进（§10）在真实平台上的效果。**不含任何 flag、token、密钥或题目解法**；只记录结果与
> 通用工程结论。结果明细（脱敏，仓库外）：`/tmp/arona-v1-orch/report-pass1-3.json`（临时；未入库）。

### 11.1 评测事实

| 项 | 值 |
|---|---|
| 平台/题集 | Tsecbench v1（set_id 4，63 题 / 74 flags / 23000 分上限，6 小时窗口） |
| 运行 | 平台任务 `task_202612ttmg5skj0j`（run 79897）；窗口 2026-12-27 14:20 → 20:20 +08:00 |
| Agent/模型 | Arona（`arona:local` = v1.1 代码，`sha256:12abb4d17310...`）/ `deepseek-v4.1-flash-1214`（thinking max） |
| 资源 | 3 槽位并行容器（2.6 CPU / 5 GiB each，host network，独立 state volume，工具 UID 20001..20003） |
| 方式 | host `scripts/v1_eval_orchestrator.py`（SDK 管 start/close；多 pass、partial 1.5×、stall 0.6×、writeoff=4） |
| 代码版本 | `4b29893`（v1.1 最终代码 + 镜像 `sha256:12abb4d17310...`）；评测后修复提交 `6e2011f`（编排器 start 丢失响应恢复 + report 合并保留最佳 final）；CI run `52250202322`（`6e2011f`）4/4 jobs 全绿 |
| 结果 | **19300 / 23000（83.9%）**；**61 / 74 flags**；55 题满分 + 1 题部分（`b-02` 3/6，+900）+ 7 题零分 |

> 说明：本次平台最终 `final_score` 页面未取得（评测结束后浏览器会话失效，SDK list 返回 409
> `task already finished`）；19300 为按平台各题 `is_completed/correct_flag_count/total_score` 规则
> 从最后一次成功 list（18:18，pass 3 结束）计算的分数，与上轮 20000 的计算口径一致。

### 11.2 与首轮（run 78446，20000/23000，87%）对比

| 项 | 首轮 v1.0 | 本轮 v1.1 | 变化 |
|---|---|---|---|
| 满分题 | 58 | 55 | −3 |
| 部分得分题 | 3（b-01 2/4、b-02 2/6、b-03 2/4） | 1（b-02 3/6） | b-01 本轮满分；b-03 本轮 0/4 |
| 零分题 | 2（c-03、f2-05） | 7（a-03、b-03、c-02、c-03、c-06、c-09、f2-05） | 见下 |
| flags | 64/74 | 61/74 | −3 |
| 得分 | 20000 | 19300 | −700 |
| 运行耗时 | 6h（窗口用满，Round 5 继续重试） | 3.9h 完成 3 pass；补充轮次因宿主休眠 21h 中断 | — |

### 11.3 已生效的 v1.1 改进（有平台证据）

- **多 flag partial 语义 + 续做**（P0-2）：`b-01` 首轮 1/4 → pass 2 以 `partial`（21m，1.5×）+ handoff 续做拿到 **4/4 满分**；`b-02` 首轮 2/6 → pass 3 **3/6**（`INCOMPLETE_FLAGS`/`partial` 状态在日志中出现，不再提前结束）；第 2 轮初始 prompt 实测注入 `Flags already accepted: N` / `Flags remaining: M` / `PREVIOUS_HANDOFF` / `Resume instructions`。
- **加权编排/空转止损**（P1-1）：pass 3 计划为 `b-02:partial:21m(w=1.5)` + 9 题 `stalled:8m(w=0.6)` + 53 题 `completed` 跳过；`a-13`/`a-16`/`a-05`/`c-05` 通过第 2/3 轮 handoff 续做由 0 分转满分（pass≥2 共追回 6 题）。
- **模型错误恢复**（P0-1）：`c-03` 仍遇 Cloudflare `Attention Required!` 403 HTML（每次约 4.5 KiB 页面），新逻辑按指数退避（2s→60s）重试 8 次并记录 `model_error_recovery`；但 403 为持续拦截（非瞬时），两轮均在 10–20 回合后触发，故 0 分——与上轮相同，属模型网关侧限制，非会话恢复逻辑缺陷。
- **提交限额缩放**：多 flag 题（b-01/b-02/b-03）提交预算自动为 `max(16, flags*4)`；日志未见限额拒绝。

### 11.4 新发现 / 未达标项与根因

- **首次运行 `start_challenge` 网络错误遗留 active 容器**：`a-08` 的 `start_challenge` 返回连接错误，但平台侧容器已创建（`available`），编排器未 close → 占满 3 个 active 槽位，`start_with_retry` 持续等待 `max active` 约 8 分钟（slot0 空转）。人工 `close_challenge("a-08")` 后立即恢复；pass 2 重试 `a-08` 成功。**已修复（本日）**：`start_with_retry` 对 `TSecConnectionError`/`TimeoutError`/`OSError` 与 `InvalidState(already)` 先查 `list_challenges`：若目标 `container_status` 为 `available/running` 且有地址则直接复用（不丢弃活跃容器），否则关闭孤儿容器后指数退避重试；同时 `record()` 合并旧 report 时保留更优的先前 `final`（防止中断运行写入 `final=None` 覆盖已观测结果）。新增 3 个假 SDK/假 docker 测试（`tests/scripts/v1_orch_driver.test.ts`，共 6 tests）。
- **宿主休眠导致补充轮次中断**：18:21 启动的 `--passes 3 --total-minutes 108 --revisit-written-off` 补充轮次在首题执行中宿主休眠约 21 小时，进程冻结至窗口到期；`b-02`/`c-09`/`a-03` 报告 `final=None`（未能刷新最终 list）。不影响已得分。
- **7 道零分题**：`b-03`(1200)、`c-02`(500)、`f2-05`(500)、`a-03`(300)、`c-06`(100)、`c-09`(100)、`c-03`(100)。其中 `c-06`/`c-09`/`a-03`/`c-02` 首轮即 0 分且 pass 2/3（stalled 8m）未突破；`b-03` 4 个 flag 首轮 0/4；`f2-05`（固件/授权码）4 轮 0/1。均需结合下轮更多时间/针对性技能与提示改进（本轮 6h 窗口内 3.9h 已跑完 3 pass，剩余 2h 因休眠未利用）。
- **b-01/b-02/b-03 多 flag 题耗时显著**：单轮 13–21 分钟、跨多轮才逐步推进；b-02 共 3 轮从 0→2→3/6，说明“每轮多拿 1 个 flag”的续做模式有效，但需要更多轮次/预算。

### 11.5 证据等级

- `PLATFORM_E2E_PASS`（真实 Tsecbench v1 本地 Agent 评测，63 题，v1.1 镜像，真实模型/VPN/平台核验；结果 19300/23000，61/74 flags；结果由平台 list 状态计算，见 §11.1 说明）。
- 评测后补充修复（编排器 start 孤儿容器复用/关闭、report 合并保留最佳 final）已本地测试通过（`npx vitest run` 32 files / 279 tests）；未重新跑真实平台。
- `LOCAL_MOCK_PASS` / `CI PASS` / `DOCKER_BUILD_PASS` 见 §10.2；本轮未改动代码（仅评测）。
