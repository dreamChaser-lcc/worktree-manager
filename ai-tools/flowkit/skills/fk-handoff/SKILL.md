---
name: fk-handoff
description: flowkit 命令：上下文快满或准备切换新会话/其他 CLI 时，生成精简交接笔记 handoff.md，方便满血新会话无缝接力。当用户输入 /fk-handoff，或说“上下文快满了”“写一份交接笔记”“换个新会话继续”时使用。
---

# fk-handoff：会话交接（防上下文爆窗）

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 什么时候用

- 当前会话轮数较多、感觉上下文接近上限，准备在 Herdr 里开一个全新会话继续；
- 准备把任务交给另一个 Agent CLI（例如从 CodeBuddy 切到 Claude Code / Codex / Gemini）继续做。

## 执行步骤

1. 运行 `node <脚本> status` 拿到当前任务目录与 `files.handoff` 路径（`<任务目录>/handoff.md`）。
2. 将当前会话中**尚未写入正式文档的临场进度**精简写入 `handoff.md`（覆盖写，控制在 40 行以内）：
   - **已完成到哪**：已经改完的文件与验证状态（附具体路径）；
   - **正在做 / 未完成**：当前卡在哪一步，还差哪些改动或验证；
   - **刚踩到的关键事实或坑**：接口实际返回差异、环境限制、用户刚口头确认的临时偏好；
   - **给下一个 Agent 的第一步动作**：明确写出新会话启动后第一件要做的事。
3. 运行 `node <脚本> handoff <任务ID>` 确认交接摘要已包含最新的 `handoff.md`。
4. 告诉用户：`handoff.md` 已就绪，现在可以在平台「Agent 指挥台」点击 **「♻️ 换新会话接力」**（或在 Herdr 新开终端运行交接命令）无缝继续。
