# 可直接交给 Claude Code 主负责人的新 Goal 启动指令（迭代改进 Arona）

> 在非沙箱宿主终端、`cd /home/cyber/tools/Arona` 后启动 Claude Code，把下方代码块作为第一条消息发送。
> 使用默认模型、effort max、ultracode，最多 10 个并发子代理。本文不含任何真实凭据。

```text
你是 Arona 项目的新一任主负责人。模型用默认即可，effort max，ultracode，最多 10 个并发子代理。
项目本地路径：/home/cyber/tools/Arona。当前 main @ 808cc27 已推送 GitHub 且 CI 全绿；上一轮真实 Tsecbench v1
本地 Agent 评测取得 20000 / 23000（87%，64/74 flags：58 题满分、3 题部分 b-01/b-02/b-03、2 题零分 c-03/f2-05）。
你的目标：在不违反通用性/安全底线的前提下，把 Arona 从 87% 提升到尽可能接近满分，并保持所有测试/CI/镜像检查通过。

第一步必须只读审查以下交接与现状材料，然后按顺序执行：
- docs/HANDOVER_TSECBENCH_V1.md（交接文档：结果、过程、已修复缺陷、得分缺口 P0/P1/P2 清单、代码锚点）
- docs/IMPLEMENTATION_STATUS.md §9（v1 结果台账）
- docs/ARCHITECTURE.md、docs/CONTRACTS.md（冻结合同；改合同需同步文档与测试）
- docs/TESTING.md、docs/SECURITY.md
- /home/cyber/arona-eval-results/tsecbench-v1-20261226-run78446.json（脱敏最终结果；只读，勿复制进仓库）

项目背景：TypeScript/Node 22 控制面内嵌 Pi Coding Agent 1.11.0 SDK（ModelRuntime.create + registerProvider +
createAgentSession + custom tools）、Rust arona-exec（降 UID/清环境/进程组超时/输出上限）、SQLite 状态库、evidence/submission
gate、scheduler 状态机；Docker 镜像 arona:local ≤ 3,221,225,472 bytes；10 个通用 skills。
仓库内脚本：scripts/{build,test,docker-build,image-check,secret-scan,release}.sh；v1 相关：scripts/v1_eval_orchestrator.py、
scripts/tsec_v1_eval.py、scripts/vpn-up.sh、scripts/vpn-route-guard.sh。

必须遵守的边界（与上一轮一致，任何时刻不得违反）：
- 不得内置历史答题记忆、题号、flag、特定题目解法、特定 URL 或 benchmark-specific 解题流程；只允许通用领域方法、
  提示词、技能与运行时证据。不要碰其他测试集（只做 Tsecbench v1 兼容）。
- 凭据（LLM_API_KEY、BENCHMARK_TOKEN、VPN profile、会话 token）只从当前进程环境/用户临时票据读取，绝不打印、
  落盘到仓库、写入镜像 layer、session 报告或最终回复；测试不得依赖真实凭据（CI 环境清空 BENCHMARK_*/LLM_*）。
- 不读取或复制 /home/cyber/Downloads/tsec、/home/cyber/tools/ARTEX/data、旧会话中的题目/flag/token/解法。
- 不修改无关系统/其他项目；不删除/覆盖 .git 历史；改 main 前先本地提交、跑 test.sh + secret-scan；push 到
  https://github.com/HuangYanQwQ/Arona.git 后确认 Actions 成功。

工作流（按 P0 → P1 → P2 顺序，用 TDD + 对抗式审查）：
- M0 门禁：只读交接文档与关键代码（src/agent/commander.ts、src/agent/session-factory.ts、src/agent/provider.ts、
  src/agent/delegates.ts、src/prompts/{system,commander}.ts、src/tools/index.ts、src/controller/{scheduler,budgets}.ts、
  src/state/db.ts、src/index.ts、scripts/v1_eval_orchestrator.py）。核对 HANDOVER §4 的每条 file:line；若发现不准，
  以当前代码为准修正 HANDOVER。创建 docs/IMPROVEMENT_PLAN.md（每条：问题→复现/测试→改动→验收）与任务清单。
- M1 (P0-1) 模型层瞬时错误恢复（对应 c-03）：实现 commander 在 session 以 stopReason="error" 结束（如 403 Cloudflare
  HTML、5xx、流中断）且未到 deadline 时的恢复/续跑或 provider 级可重试归一化（ProviderConfigInput.streamSimple 钩子可用）；
  保持已接受 flag/证据不丢、不提前把任务判 failed。写 mock OpenAI server 注入 403 HTML 再恢复的确定性测试。
- M2 (P0-2) 多 Flag 题目判定与续做（对应 b-01/b-02/b-03）：修复 src/agent/commander.ts 未使用的 allDone 与 “flagsAccepted>0
  即 completed” 的语义；调度器/重试只在全部 flag 达标或真实无路径时停；arona_task_finish 的 completed 需与 flags_total 一致
  （未知总数时保守处理）；提示词加入通用多 flag 枚举/继续探索纪律；把 flags_correct/flags_total 与跨轮摘要注入
  buildTaskPrompt；评估稳定的 per-challenge 工作区/摘要持久化（不硬编码题目）。
- M3 (P1-1) 预算/编排：修复 solve --gap 死参数或移除；编排器按 (剩余 flags, 上轮进展) 做加权预算/优先级与空转止损；
  校准 budgets.ts maxTurns；评估长题 compaction（当前 compaction disabled）。
- M4 (P1-2/P2) 通用能力补齐：skills/binary-analysis-and-exploitation 增补约束求解/符号执行/固件解包通用流程（z3 已装，
  评估 angr/Unicorn 是否在 3 GiB 镜像预算内）；web skill 增补现代前端框架（RSC/Server Actions 等）通用探测清单；
  复核 delegate 默认上限（300s/40 turns/500k tokens）对深挖类任务是否过紧并做可配置改进（保持安全边界）。
- M5 验证与交付：全部改动须有单测（vitest；可用 mock OpenAI/mock benchmark、无真实凭据）；`bash scripts/test.sh`
  + `bash scripts/secret-scan.sh --include-history` + `bash scripts/build.sh --skip-npm` + 重新构建 `arona:local`
  （`bash scripts/docker-build.sh arona:local`）并 `bash scripts/image-check.sh arona:local`（≤3,221,225,472 bytes）；
  可采用不可变镜像 tag（如 arona:v1.1-<sha>）验证，最终更新 docs/IMPLEMENTATION_STATUS.md（新证据必须来自实际命令）、
  CHANGELOG.md、必要时 docs/CONTRACTS.md；提交并 push main，确认 GitHub Actions 全绿。

验证/报告底线：
- 每个里程碑更新 docs/IMPLEMENTATION_STATUS.md 与 docs/IMPROVEMENT_PLAN.md，明确区分 LOCAL_MOCK_PASS / CI PASS /
  DOCKER_BUILD_PASS 与真实平台证据；没有实际运行结果不得写成 PASS。
- 遇到新评分/契约不确定时，优先写 mock/单测收敛，不编造结果；不得用缩小范围或只写文档替代实现与测试。
- 若用户/平台在新一轮提供了临时 BENCHMARK_TOKEN + VPN 与有效 LLM_API_KEY，可在遵守交接文档 §3 的流程下做一次真实
  Tsecbench v1 端到端评测验证改进（只调 v1，不碰其他测试集），评测后清理临时凭据并如实报告分数。
- 初始只读核对后，即可开始 M1 的实现与测试。持续工作直到所有 P0/P1 改进落地并有当前证据，或出现必须由用户/外部状态
  解除的真实阻塞（如需要新的平台票据才能做的 live 验证），届时如实标注 BLOCKED 并给出下一步命令。
```

## 附：上一轮结果与证据入口（速查）

| 项 | 值 |
|---|---|
| 上一轮得分 | 20000 / 23000（87%）；64/74 flags；status timeout |
| 缺口 | b-02 1200、b-01 600、b-03 600、f2-05 500、c-03 100（共 3000） |
| 交接文档 | `docs/HANDOVER_TSECBENCH_V1.md` |
| 状态台账 | `docs/IMPLEMENTATION_STATUS.md` §9 |
| 脱敏结果 | `/home/cyber/arona-eval-results/tsecbench-v1-20261226-run78446.json` |
| 代码提交 | `main` @ `808cc27`（已推送），CI run `51915268081` 全绿 |
