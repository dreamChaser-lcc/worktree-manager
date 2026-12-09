---
name: fk-status
description: flowkit 命令：查看任务进度并在当前阶段继续工作。当用户输入 /fk-status，或说“继续”“接着做”“看一下进度”“现在做到哪了”时使用。
---

# fk-status：查看进度并继续

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 找到任务

- 用户给了任务 ID：直接查看。
- 没给：先 `list`；只有一个任务就用它，有多个就列出来让用户选。
- 也可以运行不带 ID 的 `status`，它会取最近操作的任务。

## 2. 汇报状态

运行 `status <任务ID>`，用几句话告诉用户：

- 任务类型与轮次：需求任务写“需求”；缺陷任务写“缺陷 · 等级”；有多轮修复时写“第 N 轮（缺陷修复）”和总轮次（`roundSummary`）。
- 当前阶段和它是什么。
- 还差哪个确认（`nextStep.requiredGate`）。
- 下一步要做什么。
- 两份记录文件的完整路径（`files.cases` 和 `files.verification`），方便用户直接打开查看。
- 知识库的完整路径（`knowledgeDir`），所有任务共用。

## 3. 继续

- 任务已完成：告诉用户任务已结束，问是否还有新的调整。
- 当前阶段需要用户确认（Gate 未确认）：G1 把方案和用例的要点列出来，G2 把待验证的用例、未通过的用例、遗留问题和建议类审查问题逐条列出来；列完后都用 `references/cross-cutting.md` 的统一提问格式问用户是否确认，等用户明确回答。
- 其他情况：读任务目录下的 `input.md`、`plan.md`、`测试用例与自测结果.md`、`verification.md`、`knowledge-draft.md` 恢复上下文，按 `references/phases.md` 中当前阶段继续执行。新会话接手时先读 `references/cross-cutting.md`。之后向用户提问一律用其中的统一提问格式，编号从 Q1 重新开始。
