---
name: fk-test
description: flowkit 命令：单独启动独立测试与验收角色（flowkit-tester），为已完成开发的需求任务或缺陷修复轮次生成《测试用例与自测结果.md》、更新平台「自测信息」卡片 self-test.json，并按需执行浏览器实测验证。当用户输入 /fk-test，或在代码写完后要求单独生成测试用例、整理自测信息、跑浏览器验收时使用。
---

# fk-test：独立测试、自测卡片与浏览器验收

用法：`/fk-test [<任务ID>]`
脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

本命令用于**单独调度独立测试角色 `flowkit-tester`**（无论是在开发/修复刚结束时触发，还是当时跳过了测试、事后想补生成测试用例与自测卡片或跑浏览器实测）。

## 1. 定位目标任务与场景

1. 运行 `node <脚本> status [<任务ID>]`（未传 ID 时取最近任务；若需核对可先 `list`）。
2. 判断当前测试目标：
   - 若存在未关闭的缺陷轮次（或 `taskType === 'bug'`，或用户明确指定测最近一轮缺陷修复）：场景为 `bug`（目标文件：`self-test.json` + `修复-第N轮.md`）；
   - 否则场景为 `requirement`（目标文件：`测试用例与自测结果.md` + `self-test.json`）。若任务正处于 `P4-selfcheck`，可先 `node <脚本> advance <任务ID>` 推进到 `P5-verify`。

## 2. 确认测试执行模式（若用户尚未指明）

若用户在调用 `/fk-test` 时未明确说要不要开浏览器，先用 `references/cross-cutting.md` 的统一提问格式让用户二选一：
- **模式 A（`docs-only`，推荐默认）**：**仅生成测试用例 + 更新 `self-test.json` 自测卡片，不开浏览器**（速度快、零环境阻塞，生成后直接在平台「自测信息」Tab 一键自测）；
- **模式 B（`with-browser`）**：**生成测试用例 + 更新自测卡片 + 打开浏览器实测验证**（同时确认用 `Playwright MCP` 还是 `ego`，并展示知识库画像里已有的测试环境/账号请用户确认或补充；若需把密码/Token/Cookie 写入 `self-test.json` 必须在此明确征得同意）。

## 3. 派发独立 `flowkit-tester` 子 Agent 执行

向 `flowkit-tester` 子 agent 提供完整上下文（在全新独立上下文中运行，保护主会话窗口）：
- 插件目录绝对路径（供其读取 `references/verification.md` 与 `references/self-test.md`）；
- 任务目录绝对路径（`taskDirectory`）与文件路径映射（`files.cases`、`files.selfTest`、`input.md`、`plan.md` 或 `修复-第N轮.md`）；
- 涉及项目清单与 worktree 路径、知识库目录路径（`knowledgeDir`）；
- 执行模式（`docs-only` 或 `with-browser` + 已授权浏览器工具名与环境信息）及场景（`requirement` / `bug` 第 N 轮）。

## 4. 汇总结果与确认

收到 `flowkit-tester` 返回的报告后：
1. 若有新发现的环境/账号/经验候选，追加到任务目录 `knowledge-draft.md`。
2. 向用户汇报生成/更新的文档路径（`测试用例与自测结果.md`、`self-test.json`）、用例通过/待验证/未通过统计：
   - 若任务正处于 `P5-verify`（G2 未确认）：逐条列出待验证、未通过及遗留项，用统一提问格式请用户确认 G2（确认后 `gate <任务ID> g2 --confirm` → `advance` 进入 `P6-wrapup`）；
   - 若任务正处于缺陷轮次 `verifying` / `awaiting-confirm`：请用户确认是否接受并执行 `fix-close <任务ID> --confirm`；
   - 若是为已收尾（`done`）的历史任务补生成自测卡片与用例：直接汇报文件已就绪，可在平台「需求文档 → 自测信息」查看。
