# 需求阶段说明

阶段流转：`P0-intake` → `P1-research` → `P2-plan` → **[G1 确认技术方案]** → `P3-implement` → `P4-selfcheck` → **(分叉：按需进 `P5-verify` 跑独立测试角色，或直接跳 `P6-wrapup`)** → **[G2]** → `P6-wrapup` → `done`。

每进入新阶段先运行 `node ${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs status` 查看状态，完成后用 `advance` 推进。
> 省 Token 隔离约定：P0~P4 主流程**不要读取** `references/verification.md`、`references/self-test.md`、`references/bug-fix.md`（测试细则仅供 `flowkit-tester` 读取，缺陷细则仅供 `/fk-fix` 读取）。

## 角色调度规则（保护主会话上下文）

- **常规需求（无论单项目还是多项目）**：
  1. 主 agent 负责 P0 登记、P1 与用户确认项目画像及需求澄清、G1 呈现技术方案、P4 后的测试分叉确认与 P6 收尾；
  2. P1 深度代码/接口/Figma 调研与完整技术方案起草交给 **`flowkit-analyst`**（只读子 agent）；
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
3. **深度调研**：派 `flowkit-analyst` 读取已确认画像、项目规则、Figma 节点、接口实际响应与现有代码实现，收集技术方案素材；若需求涉及接口新增/变更，按 `templates/apidoc.md` 按需落盘精简增量版 `<任务目录>/apidoc.md`（顶部保留原始在线文档链接，附前端封装位置与实测核对状态，不写 UI 建议、纯样式需求不建空文件）；发现值得沉淀的坑记入 `knowledge-draft.md`。

## P2 完整技术方案（不捆绑写测试用例）

- 目标：产出扎实、完整的**技术方案 `plan.md`**（按 `templates/plan.md`）：
  1. 目标与范围（明确做什么、不做什么）；
  2. 调研结论（现有代码架构、可复用模块、接口字段与实际响应核对结果、设计稿关键规格）；
  3. 具体改动清单（按项目列出每个文件的修改点、核心函数/状态设计与数据流）；
  4. 影响面与风险（共用组件影响评估、异常与空数据边界处理）。
- **注意**：P2 **不编写**《测试用例与自测结果.md》，也**不预填** `self-test.json`，把测试与自测文档统一留到代码写完后的独立测试环节按需执行。

## G1 技术方案确认

- 向用户清晰呈现 `plan.md` 的完整技术方案要点（范围、核心设计、改动文件清单、影响面与风险），用统一提问格式请用户确认。
- 用户确认后：运行 `gate <任务ID> g1 --confirm` 并 `advance` 进入 P3。用户有调整意见则更新 `plan.md` 重新确认。

## P3 开发

- 派 `flowkit-implementer`（极小单文件任务可主 agent）严格按已确认的 `plan.md` 实现代码，每完成独立部分即时跑诊断清零语法/类型错误，完成后 `advance` 进入 P4。

## P4 静态代码审查与测试分叉

1. **静态审查**：派 `flowkit-reviewer` 按 `references/code-review.md` 做独立只读审查，结果写入 `verification.md`。若有“阻断”问题交 `flowkit-implementer` 修复并增量复审（最多 3 轮，超 3 轮停下请示用户），直至阻断问题清零。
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
