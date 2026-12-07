---
name: fk-next
description: flowkit 命令：把任务推进到下一阶段。当用户输入 /fk-next，或确认了方案、确认了验收结果并说“可以继续”“下一步”“按这个方案做”时使用。
---

# fk-next：推进阶段

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 确认当前状态

运行 `status <任务ID>`（省略 ID 时取最近操作的任务）。

## 2. 处理 Gate

下一步需要 Gate 时（`nextStep.requiredGate` 有值）：

- 需要确认方案（G1）：把 `plan.md` 的要点和测试用例一起列出来，然后用统一提问格式（见 `references/cross-cutting.md`）问用户是否确认。用户确认后运行 `gate <任务ID> g1 --confirm`。
- 需要确认验收（G2）：逐条列出待验证的用例、未通过的用例、遗留问题、代码审查里的建议类问题，然后用统一提问格式问用户是否接受。用户明确回复接受后运行 `gate <任务ID> g2 --confirm`。缺陷任务判定为后端、本次不修时，必须让用户明确接受“只交付证据、这次不改代码”。
- 用户没有确认，或 AI 自己判断“应该没问题”：不能置位。把要点列出来，用统一提问格式问，等用户回答。
- 用户有修改意见：用 `advance <任务ID> --to <更早的阶段>` 回退返工（方案或用例有意见回到 `P2-plan`，验收有意见回到 `P3-implement`）。

## 3. 推进

```
node <脚本> advance <任务ID>
```

- 成功：告诉用户进入了哪个阶段，并按 `references/phases.md` 开始执行新阶段。
- 返回 `GATE_NOT_CONFIRMED`：回到第 2 步。
- 已经是完成状态：告诉用户任务已结束。

## 4. 返工

用户要求返工时，用 `advance --to` 回到对应阶段。脚本会自动作废之后的 Gate 确认，需要重新走确认流程。
