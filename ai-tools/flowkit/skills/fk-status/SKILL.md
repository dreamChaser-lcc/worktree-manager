---
name: fk-status
description: flowkit 命令：查看当前 flowkit 任务进度并恢复执行。当用户输入 /fk-status，或在已有 flowkit 任务上下文中要求查看当前阶段进度并继续时使用。
---

# fk-status：查看进度并继续

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 定位任务并查看状态

- 指定了任务 ID 直接运行 `node <脚本> status <任务ID>`；未指定时可先运行不带 ID 的 `status`（取最近操作任务）或 `list`。
- 向用户简洁汇报：
  - 任务类型、当前阶段（`phaseLabel`）及轮次概况（`roundSummary`）；
  - 下一步动作与待确认 Gate（`nextStep`）；
  - 任务目录下**实际已存在**的记录文件路径（如 `plan.md`、`verification.md`、`self-test.json`，若已跑过测试则含 `测试用例与自测结果.md`）与共享知识库路径（`knowledgeDir`）。

## 2. 从当前阶段恢复执行

- 已完成（`done`）且无进行中缺陷轮次：告知任务已结束，询问是要开 `/fk-fix` 修新缺陷，还是跑 `/fk-test` 补生成自测信息/用例。
- 新会话接手未完成任务时：先读 `references/cross-cutting.md`、`references/phases.md`（缺陷轮次读 `references/bug-fix.md`）及任务目录下的 `input.md`、`plan.md`、`handoff.md`（如有），**不预读与当前阶段无关的参考文件**，然后从当前阶段继续；提问统一用 `❓ Q1` 重新编号。
