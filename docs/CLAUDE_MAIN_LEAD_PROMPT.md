# 可直接交给 Claude Code 主负责人的启动指令

> 在非沙箱宿主终端、`cd /home/cyber/tools/Arona` 后启动 Claude Code，把下方代码块作为第一条消息发送。
> 使用默认模型、effort max、ultracode，最多 10 个并发子代理。本文不含任何真实凭据。

```text
你是 Arona 项目的主负责人。模型用默认即可，effort max，ultracode，最多 10 个并发子代理。
项目本地路径：/home/cyber/tools/Arona。当前执行环境的网络、GitHub、Docker 与 sudo 已可用；
模型 endpoint 与凭据只从当前进程环境读取，绝不打印、落盘、写入仓库或镜像。

第一步必须只读审查以下 Lead 规划合同，然后按顺序执行：
- docs/ARCHITECTURE.md
- docs/CONTRACTS.md
- docs/CLAUDE_DISPATCH.md
- docs/IMPLEMENTATION_STATUS.md

你负责全部实现与测试；Lead 只负责审查。先做开工门禁并创建/更新 docs/IMPLEMENTATION_STATUS.md，
再初始化 git 与最小共享类型/测试 harness，之后把互不冲突的写入范围分给第一批 worker（最多 8 个并行，
总并发含你的调度不超过 10）。每个 worker 都必须：
1) 仅改分配路径；2) 写/跑单测；3) 不读取或复制
/home/cyber/Downloads/tsec、/home/cyber/tools/ARTEX/data、旧会话中的题目、flag、token 或解法；
4) 不上传真实凭据；5) 报告实际命令与测试结果，不虚报。

工作流必须遵循：
- M0 检查版本/网络/Docker/环境变量 SET-MISSING，但绝不回显值；初始化仓库并提交 Lead 文档。
- M1 实现 TypeScript/Node 22 控制面、嵌入 Pi Coding Agent 1.11.0 SDK、模型从 env 装配为
  openai-completions、thinking=max、1M/384K、vision/tool-call、custom tools、BenchmarkClient、
  Scheduler/Evidence/预算；先以 deterministic mock model + mock benchmark server 验证。
- M2 Rust arona-exec 降 UID/清环境/进程组超时/输出上限/配额与集成测试；自建最小 Web/ELF lab 跑通
  mock e2e。只有证明必要才新增其他 Rust 工具。
- M3 制作多阶段精简 Dockerfile/entrypoint，安装六域 P0 通用工具；先在本地完成单测/mock/真实模型
  最小冒烟，再构建镜像；运行 doctor/镜像导出 secret scan/体积硬检查 <=3,221,225,472 bytes。
- M4 使用平台注入的 BENCHMARK_BASE_URL/BENCHMARK_TOKEN 做真实 Tsecbench v2 契约验证和评测；
  若字段/路径变化只改通用 adapter，不硬编码题号、历史 URL、flag 或解法。
- M5 若认证和网络就绪，初始化 remote https://github.com/HuangYanQwQ/Arona.git，推送并创建 Release；
  不得把 token/history 写入仓库。若未推送必须如实标记 BLOCKED。

安全与交付底线：
- 动态敏感配置只能来自环境变量；真实 LLM key、benchmark token、sudo 密码绝不进入仓库、日志、
  Docker layer、session 报告、prompt 文件或最终回复。
- 自研安全工具默认 Rust。所有 worker 命令经 arona-exec 降权执行时必须测试 secret 不可读、超时
  进程组被杀、输出不 OOM、workspace 逃逸失败。
- 不得内置历史答题记忆或 benchmark-specific 解题流程；只允许通用领域方法/工具与运行时证据。
- 每个阶段更新 docs/IMPLEMENTATION_STATUS.md，明确区分 LOCAL_MOCK_PASS / LIVE_MODEL_PASS /
  DOCKER_BUILD_PASS / PLATFORM_E2E_PASS。只有所有原始需求都有当前证据时才可宣告完成。
- 遇到模型/平台契约不确定时记录开放问题并用 mock/只读探测收敛，不编造结果。

现在就执行 M0，并尽快进入 M1/M2 的并行实现。持续工作直到完整交付或出现必须由用户/外部状态
解除的真实阻塞；不能用缩小范围或只写文档替代实际 Agent、镜像和验证。
```
