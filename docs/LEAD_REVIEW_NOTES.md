# Lead Review Notes（集成前必读）

> Lead 只读审查发现。主负责人合入 worker 与推送前请逐项处理，处理结果写回 `docs/IMPLEMENTATION_STATUS.md`。

## 2026-12-25 16:10 — Git 暂存区卫生（高优先级）

当前 `main` 已有多个提交把临时并行工作区 `.workpile/` 纳入 git 跟踪，包括：

- `.workpile/worker-A` … `worker-G` 的基线副本、`node_modules` 符号链接、scratch 与 workers 草稿；
- `git ls-files .workpile` 显示超过 100 个临时文件，而真实实现文件远少于该数；
- `.gitignore` 与 `.dockerignore` 当前都没有 `.workpile/` 条目。

**要求（推送前）：**

1. 在任何 `git push`/Release 前把 `.workpile/` 加入 `.gitignore` 和 `.dockerignore`；
2. 使用 `git rm -r --cached .workpile` 并删除本地临时工作区（确认无未合入的 worker 文件）；
3. 由于尚未 push，重写/整理本地历史，彻底从将被推送的提交历史中移除 `.workpile/`（例如在集成后的干净树做 orphan/new root 或 interactive rebase，再验证 `git log --stat`/`git rev-list --objects --all | grep .workpile` 为空）；不得只在新提交里删除却保留旧提交里的 worker 草稿；
4. 验证 `git ls-files | wc -l` 只包含真实项目文件、lockfile 与 docs；
5. 再次 secret scan；不得把 worker 临时目录、scratch、rustup 下载、session 文件或真实 token 带入历史/镜像。

## 其他关注点

- 宿主 `LLM_API_KEY` 已撤销；本地真实模型烟测只能通过当前进程环境动态提供有效凭据。仓库不得实现从个人 `~/.claude/settings.json` 自动读取 token 的 fallback；`ANTHROPIC_AUTH_TOKEN` 只允许作为本地烟测进程的显式 override，最终运行时必须使用平台配置的 `LLM_API_*`。
- 主负责人每次 `git add -A` 前先检查 `git status --short`，不要把 `.workpile/`、`dist/`、`node_modules/`、`.scratch/` 或 worker 的临时二进制产物 stage。
- 集成 worker 时应合入干净的目标文件，而不是复制整个 worker sandbox。
- 最终推送前再次验证 remote 目标为 `https://github.com/HuangYanQwQ/Arona.git` 且仅推送整理后的干净 `main` 历史/标签。
