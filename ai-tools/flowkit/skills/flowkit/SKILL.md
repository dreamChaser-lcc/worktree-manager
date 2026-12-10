---
name: flowkit
description: 前端需求开发工作流，适用于在已有前端项目里开发一个需求或优化项，例如有 Figma 设计稿或接口文档，需要调研、出方案、开发、自检、验收、沉淀经验。当用户说“按工作流做这个需求”“开发这个需求”“还原这个 Figma”“对接这个接口”“优化这个页面”，或提到 flowkit、需求工作流时使用。给出缺陷、要求修 bug 时转到 `fk-fix`。不用于只需要回答问题、只解释代码，或用户明确说直接改不走流程的情况。
---

# flowkit

前端需求开发工作流：登记输入 → 需求分析与调研 → 方案 → **确认** → 开发 → 自检 → 验收 → **确认** → 文档与经验沉淀。

不含 git 提交、合并和部署；这些操作每次需要用户单独确认。

需求分析阶段（P1）会调用 `grilling` skill 逐轮向用户提问，把需求问清楚后再调研；用户说“不用问，直接做”时跳过。

缺陷任务（`taskType: bug`）走 `fk-fix` 轻量流程，不走七阶段；一轮一个 `修复-第N轮.md`，能自证归属就直接判，判不出才问，规则见 `references/bug-fix.md`。

## 先判断从哪里开始

运行 `node ${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs list`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

| 情况 | 做法 |
| --- | --- |
| 还没初始化（返回 `NOT_INITIALIZED`） | 转到 `fk-start`，它会引导用户选择任务目录 |
| 用户给出新需求 | 转到 `fk-start` |
| 用户给出缺陷、要求修 bug | 转到 `fk-fix`，缺陷任务要判定前端/后端归属 |
| 用户说“继续”“接着做”“看一下进度” | 转到 `fk-status`，再按当前阶段执行 |
| 用户要推进、收尾 | 转到 `fk-next` 或 `fk-done` |

## 执行当前阶段

1. `status <任务ID>` 读取阶段、Gate、下一步、任务文件的完整路径（`files`）和知识库的完整路径（`knowledgeDir`）。
2. 按 `references/phases.md` 中对应阶段的说明执行。
3. 完成后 `advance` 推进；遇到 Gate 时先列要点，再用统一提问格式问用户（G1 是方案和用例，G2 是逐条列出的待验证、未通过和遗留问题）。

**向用户提问，任何阶段都用 `references/cross-cutting.md` 里“向用户提问的格式”**（`❓ Q - 标题：问题` 加 `➡️ 推荐答案`，编号一次对话内连续）。纯汇报不用。

## 阶段与确认

| 阶段 | 做什么 | 产出 |
| --- | --- | --- |
| P0 登记输入 | 记录用户给的原始信息和测试安全约定 | `input.md` |
| P1 需求分析与调研 | 先读知识库，逐轮问清需求，再读设计稿、接口、现有实现 | `input.md` 的需求澄清结论、调研结论 |
| P2 方案 | 写改动清单、测试用例、验收等级，预填 `self-test.json` | `plan.md`、`测试用例与自测结果.md` 的用例部分、`self-test.json` 骨架 |
| G1 | 用户确认方案和用例后才能开发 | — |
| P3 开发 | 按方案实现 | 代码改动 |
| P4 自检 | 代码审查、诊断、参数核对、影响面检查 | `verification.md` |
| P5 验收 | 给每条用例下结论并留证据，补齐实测可用的自测入口与账号 | `测试用例与自测结果.md` 的结果部分、`self-test.json` |
| G2 | 用户接受验收结果后才能收尾 | — |
| P6 沉淀 | 候选逐条问用户后，把经验、画像、验收环境入库 | 任务目录下的 `knowledge/` |

## 必读规则

- `references/cross-cutting.md`：所有阶段都要遵守的规则，开始任何工作前先读。
- `references/phases.md`：每个阶段的具体步骤。
- `references/task-layout.md`：任务目录、状态字段和全部命令。

## 按需读取

| 文件 | 什么时候读 |
| --- | --- |
| `references/self-test.md` | 预填和更新 `self-test.json`（平台「自测信息」卡片数据源），以及询问是否保存敏感凭据时 |
| `references/knowledge.md` | P1 读知识库；任务中记候选；P6 入库 |
| `references/bug-fix.md` | 缺陷修复全程：轮次状态、归属自证或问用户、后端边界、复杂缺陷先给方案、单文件记录 |
| `references/verification.md` | 写测试用例（P2），以及确定验收等级、执行验收、记录测试账号时 |
| `references/code-review.md` | P4 代码审查，以及修复审查问题时 |
| `references/project-profile.md` | 第一次在某个项目上使用，或需要补充项目画像 |
| `references/platform-link.md` | 关联 worktree-manager 平台里的需求 |
| `references/figma.md` | 用户给了 Figma 链接 |

## 角色分工

小任务由主 agent 顺序完成。中大型任务（新页面、多项目、布局或交互复杂）按 `references/phases.md` 的分工把阶段交给 `flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`，主 agent 负责调度、写任务文档、与用户确认。

派任务时在提示里写清：插件目录的绝对路径、任务目录的绝对路径、涉及项目和各自的本地路径、这次要做什么、哪些事不能做。角色 agent 是全新上下文，只知道提示里给出的内容。
