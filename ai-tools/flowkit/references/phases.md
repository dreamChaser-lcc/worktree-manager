# 需求阶段说明

阶段流转：`P0-intake` → `P1-research` → `P2-plan` → **[G1 确认技术方案]** → `P3-implement`（**开发/多轮调整完停下汇报，等用户确认后再统一进 P4**） → `P4-selfcheck`（统一静态审查，可按用户选择跳过） → **(分叉：按需进 `P5-verify` 跑独立测试角色，或直接跳 `P6-wrapup`)** → **[G2]** → `P6-wrapup` → `done`。

每进入新阶段先运行 `node ${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs status` 查看状态，完成后用 `advance` 推进。
> 省 Token 隔离约定：P0~P4 主流程**不要读取** `references/verification.md`、`references/self-test.md`、`references/bug-fix.md`（测试细则仅供 `flowkit-tester` 读取，缺陷细则仅供 `/fk-fix` 读取）。

## 角色调度规则（保护主会话上下文 + 子 Agent `resume` 续聊）

- **主会话轻量化铁律（核心省 Token）**：
  - 主 agent 只做极轻的流程编排、元数据登记、用户沟通与 Gate 推进，**将主会话上下文控制在轻量区间**；
  - **禁止主 agent 在 P0/P1 批量看大量需求/设计截图（`ViewImage`）或深度翻阅业务源码**——只需把原始链接、图片路径与文字说明登记进 `input.md`，看图、读 Figma、翻源码和直接写入 `plan.md`/`apidoc.md` 一律交给 `flowkit-analyst` 在独立子上下文完成；
  - 子 agent 完成后**只向主 agent 返回精简要点摘要与文档路径**（严禁把几十 KB 完整方案塞回主会话）；主 agent 拿到摘要后直接汇报给用户，**严禁主 agent 再自己重复翻一遍业务源码去二次核对**；
  - **`flowkit-implementer` 返回后严禁主 agent 重复复检（强制）**：基础 lint / 语法 / `git diff --check` 已由 `flowkit-implementer` 完成，深度审查统一留给用户确认后的 P4 `flowkit-reviewer`，测试留给 P5 `flowkit-tester`。`implementer` 返回后，主 agent **必须直接信任并转述其汇报的改动清单与诊断结果**，严禁主 agent 自己再跑 `eslint` / `git diff`（含全量 diff 或 `git diff --check`）/ `npm run test*` / `node --test`，严禁 `Read`/`Grep` 业务源码二次核对，严禁手写临时脚本做模拟测试；
  - **禁止默认触发耗时后置命令**：P3 阶段主 agent 与 `flowkit-implementer` 默认**不自动执行** `graphify update .`、知识图谱/索引重建、全量构建等项目级规则（如目标仓库 `CLAUDE.md` / `AGENTS.md`）触发的非必要耗时命令（避免每轮微调白等并弄脏工作区），仅在用户明确要求时执行。
- **同会话单角色单实例强制复用铁律（详见 `references/cross-cutting.md` §6）**：
  - 主 agent 派发或 `resume` 任一子 agent 时（CodeBuddy/Claude 用 `Agent` **默认同步调用，严禁传 `name` 或 `run_in_background: true`**——既避免触发后台 Teammate 双重唤醒白烧积分，也避免 `run_in_background: true` 导致 CLI 忽略 `resume` 而重复新开实例；**Codex 显式调用 `spawn_agent`**），务必记住该角色返回末尾的 `[Agent ID: agent-...]` 或 Codex 子代理 ID，建立本会话角色映射（`analyst` / `implementer` / `reviewer` / `tester` 各 1 个）；
  - **严禁在同一主会话内重复新建同角色子 agent**（CodeBuddy/Claude 传 `resume: "<id>"`；**Codex 调 `followup_task` 复用原实例**）：
    - **G1 方案讨论 / 需求调整**：必须传 `resume: "<analystAgentId>"` 唤醒原 `flowkit-analyst` 续聊解答并局部 `Edit` 更新 `plan.md`（主 agent 严禁自己翻业务源码或全量重写 `plan.md`）；
    - **P3 开发后调整 / 重构 / P4 阻断项返工**：必须传 `resume: "<implementerAgentId>"` 唤醒原 `flowkit-implementer` 衔接已有代码上下文继续修改；
    - **P4 二轮/多轮静态复审**：必须传 `resume: "<reviewerAgentId>"` 唤醒原 `flowkit-reviewer` 增量复审（除非用户明确要求新开盲审）；
    - **P5 返工后复测**：必须传 `resume: "<testerAgentId>"` 唤醒原 `flowkit-tester` 衔接用例与环境继续验证；
  - 仅在旧实例 `resume` 报错/爆窗、用户明确要求新开、或换了新主会话（不可跨主会话 `resume`）时才新建；
  - **平台定向/复用指令**：收到 `[定向续聊子 Agent: ... | Agent ID: agent-xxx]` 时直接同步调用 `Agent({ resume: "agent-xxx" })`（禁传 `run_in_background: true` / `name`）零重读透传并简明转述；收到 `[本会话已有子 Agent 映射 ...]` 时严格按映射 ID 同步 `resume` 复用。
- **常规需求（无论单项目还是多项目）**：
  1. 主 agent 负责 P0 登记、P1 与用户确认项目画像及核心需求澄清、G1 呈现方案要点与转发 `resume` 讨论、P4 后的测试分叉确认与 P6 收尾；
  2. P1 深度需求看图/代码/接口/Figma 调研、P2 直接落盘 `plan.md`（及按需 `apidoc.md`）与 G1 `resume` 答疑修改交给 **`flowkit-analyst`**（仅写任务目录文档，严禁改业务代码）；
  3. G1 确认后，P3 代码实现与 P4 阻断项修复交给 **`flowkit-implementer`**；
  4. P4 静态代码审查交给 **`flowkit-reviewer`**（只读盲审）；
  5. P4 通过后，若用户选择生成测试用例/自测卡片或跑浏览器验证，一律交给独立的 **`flowkit-tester`** 子 agent！
- **极微小改动例外**（仅改 1 个已知文件的几行文案/常量）：可由主 agent 直接调研、写代码与按清单自检，但**同样必须产出 `plan.md` 技术方案并经 G1 确认**。

## P0 登记输入

1. 用 `create` 建任务并关联平台需求（见 `references/platform-link.md`）。若平台**精确匹配到唯一需求**，直接用一句话汇报关联到的需求名、分支与涉及项目，**不在此停顿干等确认**，直接填写 `input.md` 并 `advance` 进入 P1。
2. 填写 `input.md`：原始链接（若平台快照已有 `requirementUrl` 直接带入）、Figma 链接（含节点 ID）、接口文档、用户要求、测试安全约定（未提及写“无”）、涉及项目。

## P1 需求分析与调研

1. **确认项目画像（必做，放在 P1 开场）**：
   - 先读知识库 `knowledge/INDEX.md` 及涉及项目的 `knowledge/profiles/<项目名>.md`：
   - **已有画像**：提取核心摘要（框架/编码规范、构建启动方式、已知测试环境/账号概要）展示给用户，用统一提问格式请用户确认本次是否沿用（或有无更新）；
   - **尚无画像**：先快速扫描仓库 `package.json` 与目录结构，按 `references/project-profile.md` 起草画像摘要，用统一提问格式请用户确认后写入 `knowledge/profiles/<项目名>.md` 并登记到 `INDEX.md`。
   - *技巧*：画像确认可与首轮需求澄清问题放在同一轮一并提问，减少来回轮次。
2. **需求澄清（必做，除非用户明确说“不用问，直接做”）**：
   - 针对需求中的模糊边界、交互细节、异常场景逐轮用统一提问格式澄清，结论逐条记入 `input.md` 的“需求澄清结论”。
   - **不重复复述确认**：澄清问题全部答完后，**不再额外停一轮做“完整理解复述确认”**，直接派 `flowkit-analyst` 深度调研并进入 P2 出技术方案！
3. **深度调研与直接落盘方案**：派 `flowkit-analyst` 读取已确认画像、需求图文、项目规则、Figma 节点、接口实际响应与现有代码实现，直接将完整技术方案落盘到 `<任务目录>/plan.md`（若涉及接口新增/变更同步按 `templates/apidoc.md` 直接落盘精简增量版 `<任务目录>/apidoc.md`，知识库候选记入 `knowledge-draft.md`），并仅向主 agent 返回精简要点摘要与 `[Agent ID]`。主 agent 拿到摘要后不再重复读源码，直接 `advance` 进入 P2 发起 G1 确认。

## P2 完整技术方案（不捆绑写测试用例）

- 目标：由 `flowkit-analyst` 直接落盘扎实、完整的**技术方案 `plan.md`**（按 `templates/plan.md`）：
  1. 目标与范围（明确做什么、不做什么）；
  2. 调研结论（现有代码架构、可复用模块、接口字段与实际响应核对结果、设计稿关键规格）；
  3. 具体改动清单（按项目列出每个文件的修改点、核心函数/状态设计与数据流）；
  4. 影响面与风险（共用组件影响评估、异常与空数据边界处理）。
- **注意**：P2 **不编写**《测试用例与自测结果.md》，也**不预填** `self-test.json`，把测试与自测文档统一留到代码写完后的独立测试环节按需执行。

## G1 技术方案确认（支持 `resume` 唤醒原 `flowkit-analyst` 续聊）

- 主 agent 直接基于 `flowkit-analyst` 返回的精简要点摘要呈现 `plan.md` 核心内容（范围、核心设计、改动文件清单、影响面与风险），用统一提问格式请用户确认。
- **用户追问细节或提出调整意见时**：**禁止主 agent 自己重读业务源码或全量读/重写 `plan.md`**；主 agent 直接调用 `Agent({ resume: "<analystAgentId>", prompt: "用户问题/修改意见..." })` 唤醒原 `flowkit-analyst` 作答并局部 `Edit` 更新 `plan.md`，再把简明答复与修订点反馈给用户确认。
- 用户确认后：运行 `gate <任务ID> g1 --confirm` 并 `advance` 进入 P3。

## P3 开发（开发/调整完先停下汇报，绝不自动跑 `flowkit-reviewer`）

- 派 `flowkit-implementer`（极小单文件任务可主 agent）严格按已确认的 `plan.md` 实现代码，每完成独立部分即时跑诊断清零语法/类型错误。**若同一次主会话内已经开过 `flowkit-implementer`（例如方案调整后重构、用户提多轮微调），必须传 `resume: "<implementerAgentId>"` 复用原实例，严禁重开新实例。**
- **P3 实质变更同步更新方案文档**：若本次在 P3 遇到**补充正式接口、接口口径变化、需求范围/逻辑或改动文件变更**等实质调整（无需退回 P2 重做调研时），主 agent 在派发/唤醒 `flowkit-implementer` 时一并要求其改完代码后**顺手原地 `Edit` 更新 `<任务目录>/plan.md` 对应小节**（替换旧接口表/改动清单、清理已解决的「待确认」项，严禁仅在顶部贴补丁留旧正文；涉及正式接口时同步创建或更新 `apidoc.md`）；若为大范围需求变更需退回 P2 重新确认 G1，则 `resume` 原 `flowkit-analyst` 原地更新 `plan.md`。纯样式微调/文案微改/修小 bug 不强制改 `plan.md`。
- **严禁重复复检与自动进入 P4 审查**：`flowkit-implementer` 返回后，主 agent **严禁再自己跑 `eslint` / `git diff` / 单测 / `graphify update`、严禁读业务源码或写临时测试脚本复核**；无论是 P3 首次开发完成，还是后续你根据用户意见做了多轮代码调整/重构，**每次改完都必须直接转述子 agent 汇报并停留在 `P3-implement`**，先向用户汇报改动文件清单、变更要点与 lint/诊断结果，并用统一提问格式请用户决定下一步：
  - **选项 ①（推荐）：确认当前代码改动，进入 P4 统一静态代码审查（`flowkit-reviewer`）**；
  - **选项 ②：跳过静态审查，直接进入测试三选一或收尾**（如用户选择跳过审查直接收尾，运行 `gate <任务ID> g2 --confirm` → `advance <任务ID> --to P6-wrapup`；若选择跳过审查直接派 `flowkit-tester`，运行 `advance <任务ID> --to P5-verify`）；
  - **用户直接提出继续调整/微调意见**：保持在 `P3-implement`，`resume` 原 `flowkit-implementer` 修改代码，改完再次停在 P3 汇报，直到用户全部调整满意并确认后才统一进 P4。

## P4 统一静态代码审查与测试分叉

1. **按确认统一审查**：仅在用户明确确认当前代码改动可进入审查后，运行 `advance <任务ID>` 进入 `P4-selfcheck`，派 `flowkit-reviewer` 按 `references/code-review.md` 做一次性统一只读审查，结果写入 `verification.md`。
   - **阻断项闭环**：若审查发现“阻断”问题，传 `resume: "<implementerAgentId>"` 交原 `flowkit-implementer` 定点修复，修完后**自动传 `resume: "<reviewerAgentId>"` 交原 `flowkit-reviewer` 做一次增量复审闭环**（最多 3 轮，超 3 轮停下请示用户），直至阻断问题清零。
   - **用户中途再提新调整**：若 P4 之后用户主动提出新的代码改动需求，先 `advance <任务ID> --to P3-implement` 交原 `flowkit-implementer` 修改，改完按 P3 规则**停下汇报等确认**，不得自动重跑 `flowkit-reviewer`。
2. **开发完成分叉询问（替代原强制串行 P5）**：
   静态审查通过后，主 agent 汇报实际改动文件、静态自检结论与审查建议项（如有），然后用统一提问格式提供**三选一**请用户决定下一步：
   - **选项 ①：跳过测试生成，直接开发收尾**（适合简单改动或用户自行测试）；
   - **选项 ②（推荐常规需求）：派独立 `flowkit-tester` 仅生成测试用例 + 自测卡片 `self-test.json`（不开浏览器）**；
   - **选项 ③：派独立 `flowkit-tester` 生成测试用例 + 自测卡片 + 开浏览器实测验证**（选此项后按 `/fk-test` 第 3 步先由主 Agent 一次打包 Pre-flight 检查：按场景默认推荐 `ego-browser` 或 `Playwright MCP`、探测本地 dev server 端口与归属 worktree 目录、确认账号环境后再派出）。
3. **按用户选择流转**：
   - 用户选 **①**：视为接受当前代码与静态自检结果，运行 `gate <任务ID> g2 --confirm`，再运行 `advance <任务ID> --to P6-wrapup` 直接进入 P6 收尾！
   - 用户选 **② 或 ③**：运行 `advance <任务ID>` 进入 `P5-verify`。

## P5 测试与验收（由独立 `flowkit-tester` 执行）

- 主 agent 派出 `flowkit-tester` 子 agent（传入任务目录、涉及项目 worktree、知识库路径，以及模式 `docs-only` 或 `with-browser`）。
- `flowkit-tester` 在独立上下文中读取 `references/verification.md` 与 `references/self-test.md`，生成《测试用例与自测结果.md》、补全 `self-test.json` 自测卡片，并在 `with-browser` 模式下执行浏览器实测与截图留证。
- **G2 验收确认**：主 agent 将 `flowkit-tester` 返回的用例统计、自测卡片就绪情况以及所有 `⏳ 待验证` / `❌ 未通过` / 遗留问题逐条列给用户确认：
  - 用户确认接受：`gate <任务ID> g2 --confirm` → `advance` 进入 P6；
  - 若实测发现代码 bug 需返工：`advance <任务ID> --to P3-implement` 交 `flowkit-implementer` 修复后再审。

## P6 文档与经验沉淀（打包一次确认）

1. 若项目本身有维护需求/变更说明文档的惯例，按需更新。
2. 读 `knowledge-draft.md`：
   - **没有候选**：直接汇报“本次没有需要额外沉淀的知识库条目”，不硬凑；
   - **有候选**：将所有候选**合并成一张编号清单**（1, 2, 3… 写明内容与目标文件），用**一个**统一提问请用户一次性确认（例如推荐答案“全部入库”，用户也可回“仅 1、3 入库”或“都不入”），**不再逐条刷屏提问**！
3. 按用户回复写入 `knowledge/` 并更新 `INDEX.md`，运行 `advance <任务ID>` 进入 `done`，输出最终改动与文档路径汇总（不自动执行 git 提交或修改平台需求状态）。
