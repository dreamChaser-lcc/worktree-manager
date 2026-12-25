---
name: flowkit
description: 前端需求开发工作流，适用于按规范流程完成需求开发或缺陷修复（需求分析 → 完整技术方案 → 确认 → 代码实现 → 静态代码审查 → 按需启动独立测试角色生成用例/自测卡片/浏览器验证 → 经验沉淀）。当用户提到 flowkit、需求工作流、/fk-start、/fk-fix、/fk-test，或明确说“按工作流做这个需求”时使用。不用于普通问答、简单代码解释，或用户明确说直接改不走流程的情况。
---

# flowkit

> 维护约定：每次修改或升级 `flowkit` 的阶段流程、命令、角色分工或规则时，**必须同步更新 `USAGE.md`**（以及 `README.md`、`VERSION.md`、`CHANGELOG.md`），并重新运行安装脚本同步全局副本。

前端需求开发工作流：登记输入 → 项目画像确认与需求调研 → **完整技术方案（`plan.md`）** → **[G1 确认]** → 代码开发 → 静态代码审查 → **（由用户选择：直接收尾 / 派独立测试角色生成用例与自测卡片 / 含浏览器实测）** → 经验沉淀。

不含 git 提交、合并、部署，也不自动修改 worktree-manager 平台的需求状态；涉及写外部系统的操作每次须用户单独确认。

缺陷任务（`taskType: bug`）走 `/fk-fix` 轻量轮次（一轮一个 `修复-第N轮.md`，静态优先定位，修完同样由用户选择是否启动独立测试角色），规则专见 `references/bug-fix.md`。

## 1. 先判断路由到哪个子命令

运行 `node ${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs list`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）：

| 情况 | 转到 |
| --- | --- |
| 尚未初始化（返回 `NOT_INITIALIZED`）或给出新需求 | `fk-start` |
| 给出缺陷、要求修 bug | `fk-fix` |
| 单独要求生成测试用例、更新自测卡片或跑浏览器验收 | `fk-test` |
| 说“继续”“接着做”“看下进度” | `fk-status` |
| 确认了方案/结果要推进下一阶段，或收尾 | `fk-next` / `fk-done` |
| 上下文快满准备切新会话 | `fk-handoff` |

## 2. 阶段与门控（需求主线）

| 阶段 | 核心动作 | 产出 |
| --- | --- | --- |
| `P0-intake` 登记输入 | 建任务并只读抄取平台需求快照（唯一匹配直接汇报推进，不干等确认），记录原始输入与测试安全约定 | `input.md` |
| `P1-research` 需求分析与调研 | **开场必确认项目画像**（有画像确认是否沿用，无画像当场起草确认建立）；逐轮澄清疑问（答完不重复复述）；派 `flowkit-analyst` 深度调研 | `input.md` 澄清结论、项目画像 |
| `P2-plan` 技术方案 | 基于调研产出扎实完整的**技术方案 `plan.md`**（不在此阶段捆绑写测试用例和 `self-test.json`） | `plan.md` |
| **G1** | 用户确认技术方案 `plan.md` 后才允许写代码 | — |
| `P3-implement` 开发 | 派 `flowkit-implementer` 实现代码并跑即时诊断；**主 Agent 直接转述汇报并停在 P3，严禁重跑 lint/`git diff`/单测/读源码或跑 `graphify update`，也绝不自动跑 `flowkit-reviewer`**（用户可连续多轮微调，确认后再统一审查，也支持跳过审查直达测试/收尾） | 代码改动 |
| `P4-selfcheck` 统一静态审查 | 用户确认后进入：派 `flowkit-reviewer` 一次性统一只读静态审查（查出阻断项交原 `implementer` 修复并自动增量复审闭环）；完成后提供**测试三选一**（①直接跳 P6 收尾 ②派 `flowkit-tester` 仅生成用例与自测卡片 ③派 `flowkit-tester` 含浏览器实测） | `verification.md` |
| `P5-verify` 测试与验收（按需） | 选 ② 或 ③ 时进入：由独立 **`flowkit-tester`** 子 agent 生成用例、补全 `self-test.json` 及按需跑浏览器实测 | `测试用例与自测结果.md`、`self-test.json` |
| **G2** | 选 ① 时随跳过确认置位；选 ②/③ 时用户确认测试与验收结果后置位 | — |
| `P6-wrapup` 沉淀收尾 | `knowledge-draft.md` 候选合并为一张编号清单**打包一次确认**入库，推进至 `done` | `knowledge/` |

**向用户提问一律遵守 `references/cross-cutting.md` 的统一格式**（`❓ QN - 标题` + `➡️ 推荐答案`）。

## 3. 规则按需读取（严禁一股脑全读，节省上下文 Token）

- **主流程必读**：`references/cross-cutting.md`、`references/phases.md`（命令速查见 `references/task-layout.md`）。
- **严格按需加载**（未命中场景不读）：
  - `references/knowledge.md` & `references/project-profile.md`：P1 确认/新建项目画像及 P6 沉淀入库时；
  - `references/platform-link.md`：建任务关联或刷新平台快照时；
  - `references/figma.md`：需求含 Figma 设计稿时；
  - `references/code-review.md`：仅 P4 静态代码审查（`flowkit-reviewer`）读取；
  - `references/verification.md` & `references/self-test.md`：**仅供独立测试角色 `flowkit-tester` 与 `/fk-test` 读取**（P0~P4 主流程不读）；
  - `references/bug-fix.md`：**仅供 `/fk-fix` 缺陷修复读取**。

## 4. 四角色分工（主会话瘦身 + 同会话单角色单实例强制复用）

常规需求（无论单项目还是多项目）默认通过子 agent 隔离重度上下文；主 agent 严禁在 P0/P1 批量看大图或深度翻源码，也严禁在 `implementer` 返回后重复跑 lint/`git diff`/单测/读源码或自动执行 `graphify update` 等耗时后置命令，仅做轻量编排与用户沟通；仅单文件几行配置/文案的微型改动可由主 agent 直做（同样必写 `plan.md` 经 G1 确认）：
- **`flowkit-analyst`**（调研与方案落盘）：在独立上下文中翻源码 / 需求截图 / Figma / 接口，**直接落盘 `<任务目录>/plan.md`（及按需 `apidoc.md`、`knowledge-draft.md`）** 并仅回传精简要点摘要与 `[Agent ID]`，严禁修改业务代码；
- **`flowkit-implementer`**（开发实现）：按 G1 确认的 `plan.md` 写代码、调整重构与修阻断项；若 P3 遇到补充正式接口、范围/核心逻辑变化等实质变更，改完代码顺手原地 `Edit` 同步 `plan.md`（及按需 `apidoc.md`），严禁只贴补丁留旧正文；
- **`flowkit-reviewer`**（只读审查）：P4 独立静态 Code Review 与增量复审；
- **`flowkit-tester`**（独立测试验收）：代码完成后按用户选择单独启动，负责生成《测试用例与自测结果.md》、维护 `self-test.json` 及可选浏览器实测，绝不改业务代码。

**单角色单实例复用铁律**：同一次主会话内，上述四个角色**每个角色默认只新建 1 个实例**！后续再次需要同一角色（G1 讨论/改方案、代码重构、阻断项返工、多轮复审、复测）时，**必须复用原实例**（CodeBuddy/Claude 传 `resume: "<该角色已有的 Agent ID>"`；**Codex CLI 显式调用 `spawn_agent` 创建、`followup_task` 复用，不可因工具名差异退回主会话直做**），严禁重复新开导致上下文断裂（仅旧实例报错/爆窗、用户要求新开、或换了新主会话时例外）。派发子 agent 时在 prompt 中写清：插件目录绝对路径、任务目录绝对路径、涉及项目名称与 worktree 路径、知识库路径、本次职责与禁止事项；收到 `[定向续聊子 Agent: ... | Agent ID: agent-xxx]` 或 `[本会话已有子 Agent 映射 ...]` 时必须严格按该 ID 复用。
