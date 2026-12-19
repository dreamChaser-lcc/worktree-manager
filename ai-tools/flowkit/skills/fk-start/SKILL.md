---
name: fk-start
description: flowkit 命令：开始一个需求开发任务。当用户输入 /fk-start，或明确要求按 flowkit 工作流开发新需求时使用。
---

# fk-start：开始需求任务

用法：`/fk-start [<任务ID>] ["<标题>"]`，也可不带参数由上下文提取。
脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。
开始前先读 `references/cross-cutting.md` 与 `references/phases.md`（**不预读** `verification.md`、`self-test.md`、`bug-fix.md`）。

## 1. 确认任务目录

运行 `init --print-only`：
- 返回 `alreadyInitialized`：直接使用，不询问。
- 未初始化：将建议的 `workspaceDir` 用统一提问格式请用户确认后执行 `init --dir <目录>`。

## 2. 创建任务并关联平台需求快照

- 任务 ID：用户未指定时生成 `T-<yyyyMMdd>-<简短英文名>`。
- 运行：
  ```bash
  node <脚本> create <任务ID> --title "<标题>" [--requirement "<需求名或平台任务ID>"]
  ```
- 按 `references/platform-link.md` 处理 `requirementLink`（flowkit 只读抄快照，不改平台需求状态）：
  - **`linked: true`（唯一匹配）**：用一句话汇报已关联的需求名、分支、需求链接与涉及项目，**不在此停下干等确认**；顺手运行 `find --requirement <平台任务ID>` 检查同需求是否已有旧的独立 `bug` 任务（若有才询问是否归并，没有则直接继续第 3 步）。
  - `MULTIPLE_MATCH`：列出候选让用户选定后 `link`。
  - `NOT_FOUND` / `PLATFORM_UNREACHABLE`：问用户是换关键词重新 `link` 还是手工提供项目路径。
  - `EXISTING_REQUIREMENT_TASK`：同需求已有需求任务，不重复新建，直接切到已有任务继续（若是修 bug 则转 `/fk-fix`）。

## 3. 登记输入（P0）并直接推进到 P1

1. 填写 `<任务目录>/input.md`：原始需求链接（快照有 `requirementUrl` 直接带入）、Figma 链接与节点 ID、接口文档、文字说明与截图路径、用户明确要求（原样逐条列）、测试安全约定（未提写“无”，不编造）、涉及项目。
   - **主会话瘦身约定**：若原始需求文档包含大量图片或长篇页面，P0/P1 仅登记文字要点与图片路径到 `input.md`，**严禁在主会话内批量 `ViewImage` 或深度翻阅业务源码**，把重度看图与源码调研留给 `flowkit-analyst`。
2. 运行 `node <脚本> advance <任务ID>` 进入 `P1-research`。

## 4. P1 开场：确认项目画像 + 需求澄清 → 派 `flowkit-analyst` 调研并直接落盘方案

1. **必做：读取并向用户确认项目画像**（见 `references/knowledge.md`）：
   - 查 `knowledge/INDEX.md` 与涉及项目的 `knowledge/profiles/<项目名>.md`；
   - **已有画像**：列出画像核心摘要（技术栈/规范、构建启动方式、已知验收环境/账号概要），用统一提问格式请用户确认本次是否沿用；
   - **尚无画像**：快速扫描项目 `package.json` 与目录结构起草画像摘要，用统一提问格式请用户确认后建立画像文件。
2. **需求澄清**：除非用户明确说“不用问，直接做”，把需求中的模糊范围、交互细节、异常边界用统一提问格式向用户提问（第一轮可与项目画像确认合并同屏提问）。用户答复后逐条写入 `input.md` 的“需求澄清结论”。
3. **派 `flowkit-analyst` 深度调研并直接落盘 `plan.md`（去掉尾声重复复述确认）**：
   - 澄清问题答完后，**不再多停一轮做“完整理解复述确认”**；
   - 常规需求（无论单项目还是多项目）派出 **`flowkit-analyst`** 深度检索需求截图、代码、接口响应与设计稿，**由 `flowkit-analyst` 直接写入 `<任务目录>/plan.md`（及按需 `apidoc.md`、`knowledge-draft.md`）**，只向主 agent 返回精简要点摘要与 `[Agent ID]`（**P2 不写测试用例文档、不预填 `self-test.json`**）；
   - 主 agent 记住 `[Agent ID]`，不重读业务源码，直接运行 `advance <任务ID>` 到 `P2-plan`，基于摘要向用户发起 **G1 确认**！后续 G1 讨论中若用户追问源码细节或要求修改方案，优先通过 `Agent({ resume: "<analystAgentId>" })` 唤醒原 `flowkit-analyst` 续聊解答并局部 `Edit` 更新 `plan.md`。
