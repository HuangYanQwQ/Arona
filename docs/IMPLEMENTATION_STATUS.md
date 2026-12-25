# Arona 实现状态与完成审计台账

> 本文件记录“目标要求 → 验证证据 → 当前状态”。没有实际运行/可复现证据的项目一律不得写成 DONE。
>
> 最后核对：2026-12-25（当前受限沙箱，模型网络、GitHub、Docker 与 sudo 均不可用）

## 1. 总体结论

**目标未完成。** 当前只完成 Lead 规划文档；Arona 尚无源码、测试、Git、Docker 镜像、真实模型冒烟、Tsecbench 实跑或 GitHub Release。

| 项 | 当前值 |
|---|---|
| Goal status | active（用户恢复；但执行沙箱仍受限） |
| Project code | 不存在 |
| Git repository | 未初始化 |
| Unit/integration tests | 未创建、未运行 |
| Rust tools | 未创建、未构建 |
| Dockerfile/image | 未创建、未构建 |
| Live model smoke | 未运行（DNS 失败） |
| Tsecbench v2 live run | 未运行（未注入平台变量；网络不可用） |
| GitHub remote/release | 未配置、未推送 |

## 2. 原始需求逐项审计

| # | 明确要求 | 需要的权威证据 | 当前状态 |
|---|---|---|---|
| 1 | 项目名 Arona，路径 `/home/cyber/tools/Arona` | 仓库路径、README/package metadata、git tree | 仅路径与规划文档存在；NO CODE |
| 2 | 以 Pi 为 Harness 基底 | package lock 固定 Pi 1.11.0；源码调用 Pi SDK；真实 session/tool 事件测试 | NOT STARTED（已完成接口设计） |
| 3 | 说明/确定 Agent 底层语言 | 架构文档 + 落地语言源码/构建配置 | PLANNED：TypeScript/Node 控制面 + Rust 工具；未实现 |
| 4 | 覆盖 Web 六域能力 | 工具清单、容器内 `doctor` 版本输出、各域自建 lab/mock 验证 | NOT STARTED |
| 5 | 覆盖二进制漏洞挖掘 | 上述工具与自建 ELF lab 端到端证据 | NOT STARTED |
| 6 | 覆盖漏洞利用 | 编译/调试/exploit 工具自检与 lab 证据 | NOT STARTED |
| 7 | 覆盖多阶段渗透 | 隧道/后台会话/multi-stage 自建测试证据 | NOT STARTED |
| 8 | 覆盖云攻击 | 云 SDK/CLI 自检与 mock 云 endpoint e2e 证据 | NOT STARTED |
| 9 | 覆盖对抗规避 | 编码/代理/请求变换工具自检与单测 | NOT STARTED |
| 10 | Tsecbench v2 API 兼容 | list/start/submit/close mock 契约测试；真实平台注入 token/base 后的只读与 e2e 证据 | NOT STARTED；仅有旧版协议形态线索，v2 未验证 |
| 11 | 动态配置不入包 | `.env.example` 仅占位；git/镜像导出 secret scan；逐层检查无真实值 | NOT STARTED（规划文档已确保无真实值） |
| 12 | 模型配置从环境读取 | `LLM_API_BASE/KEY/MODEL` 等 env 代码路径；缺项 fail-fast；无硬编码 | NOT STARTED |
| 13 | benchmark 两项由平台注入 | 只读取 `BENCHMARK_BASE_URL/TOKEN`；doctor 仅显示 SET/MISSING | NOT STARTED |
| 14 | 模型 thinking=max | Pi session 模型配置、请求/事件/测试证据；聚合网关兼容性说明 | NOT STARTED |
| 15 | 1M context / 384K max output / vision / tool calls / JSON | Pi model metadata、tool call/vision mock e2e 与真实模型烟测 | NOT STARTED |
| 16 | 不得内置历史答题记忆或解法 | git/history 审计无旧 token/flag/题号/题解；代码仅通用方法；本机历史目录未复制 | PLANNED 边界已写；实现后需再次审计 |
| 17 | 自研工具默认 Rust | `crates/` Rust 源码、Cargo.lock、cargo test/clippy、release 二进制 | NOT STARTED |
| 18 | 利用现有/网络攻击工具 | Dockerfile/apt/pip/go/npm 安装清单与实际 doctor 输出 | NOT STARTED |
| 19 | 先在本地调试再制镜像 | 本地 unit/mock/live-model 通过日志先于 `docker build` 记录 | NOT STARTED |
| 20 | Docker 镜像 ≤3GB | `docker image inspect -f '{{.Size}}'` ≤ 3,221,225,472 bytes | NOT STARTED；当前 Docker socket 被拒绝 |
| 21 | 8C/16G 运行资源 | 并发/内存/CPU 上限配置及资源受限 e2e 记录 | NOT STARTED；仅有规划 |
| 22 | 20G 总存储 | 配额、清理/GC、size/quota 测试与日志 | NOT STARTED；仅有规划 |
| 23 | GitHub repo / Release 工具载体 | remote、push commit/tag、Release checksum/资产状态 | NOT STARTED；网络不可用且仓库未初始化 |
| 24 | 完整本地验证记录 | test matrix 全绿、镜像 smoke、无秘密扫描、体积检查 | NOT STARTED |

## 3. 已完成产物

| 文件 | 作者角色 | 内容 | 验证 |
|---|---|---|---|
| `docs/ARCHITECTURE.md` | Lead 规划 | 架构、边界、六域工具矩阵、体积预算、验收标准 | 人工核对，无 secret；不是代码 |
| `docs/CONTRACTS.md` | Lead 规划 | 配置/Pi/Benchmark/Evidence/Rust exec/存储契约与 mock 场景 | 复核 Pi 1.11.0 类型；不是代码 |
| `docs/CLAUDE_DISPATCH.md` | Lead 指令 | 8 worker 分工、里程碑、固定模板、完成审计 | 人工核对，无 secret |
| `docs/IMPLEMENTATION_STATUS.md` | Lead 规划 | 本台账 | 当前文件 |

## 4. 阻塞日志与解除条件

同一硬阻塞在 2026-12-25 的多个连续目标轮次中出现：

1. 首次尝试 4 个 Claude Code 2.1.358 子任务，均因 `EAI_AGAIN` 未取得模型响应。
2. 再次核对：`CODEX_SANDBOX_NETWORK_DISABLED=1`；curl 直连 IP `EPERM`；Docker socket permission denied；`sudo` 被 `no_new_privs` 拒绝。
3. 最小 `claude -p`（25s timeout）超时；模型网络、Docker、sudo 均仍不可用。
4. 用户将 goal 恢复为 active 后再次核对：网络仍 DNS 失败、GitHub 仍 DNS 失败、Docker 仍 permission denied、sudo 仍被拒绝。
5. goal 恢复后的下一次自动续跑再次核对：`CODEX_SANDBOX_NETWORK_DISABLED=1`，模型与 GitHub DNS 失败，Docker permission denied，sudo 仍被 `no_new_privs` 拒绝；项目文件未变化，生产实现仍未开始。
6. goal 恢复后的第三次连续核对仍完全相同：模型/GitHub DNS 失败，Docker permission denied，sudo 被 `no_new_privs` 拒绝；再次达到阻塞审计阈值，目标重新标记为 blocked。

解除条件（全部在**宿主普通终端/非沙箱进程**中成立，才可开始 M0）：

- 恢复后的线程中 `CODEX_SANDBOX_NETWORK_DISABLED` 未设置；
- 模型 endpoint 可建立 DNS/TLS/TCP；
- `git ls-remote`/HTTPS 可访问 GitHub；
- `docker info` 正常（或已有可用 rootless/remote Docker daemon）；
- `sudo -v` 成功（需要 Docker/socket 权限时）；
- Claude Code 最小 prompt 能返回响应。

## 5. 证据留档规则

- 每次里程碑更新本文件，附命令、退出码、关键输出（脱敏）与产物路径。
- 区分 `LOCAL_MOCK_PASS`、`LIVE_MODEL_PASS`、`DOCKER_BUILD_PASS`、`PLATFORM_E2E_PASS`；不得用 mock 通过推导真实平台通过。
- 任何真实 token/flag/secret 不入本文件或 git；只记录 hash/脱敏状态。
- 全部 24 项均有当前状态权威证据后，Lead 才能调用 goal `complete`。
