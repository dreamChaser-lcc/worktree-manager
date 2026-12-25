# 变更日志

本文件记录技术层面的变更。面向使用者的版本说明见 `VERSION.md`。

## 0.5.11 - 2026-12-25

### 变更

- **`references/cross-cutting.md`、`references/phases.md`、`agents/flowkit-*.md`**：
  - 规定 CodeBuddy / Claude Code 下单子 Agent 派发与 `resume` 续聊均默认同步调用（不传 `name` / `run_in_background: true`），且四角色完成后仅通过最终输出汇报，禁止额外调 `SendMessage` 重复向 `team-lead` 发送报告，既消除 Auto-Team 退出 `[Framework Auto-Notification]` 导致的双重唤醒与积分浪费，也防止 `run_in_background: true` 导致 CLI 忽略 `resume` 参数而重复新开实例。
- **`scripts/flowkit.mjs`、`templates/修复轮次.md`、`references/bug-fix.md`、`skills/fk-fix/SKILL.md`**：
  - 缺陷修复轮次文件改为按 `type === 'bug'` 独立从 1 开始计数（`fixRound`），首次缺陷修复生成 `修复-第1轮.md`（兼容已存在的旧总轮次命名文件）；要求 TAPD 缺陷必须附可点击 Markdown 链接。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.10 - 2026-12-23

### 变更

- **`references/cross-cutting.md`、`references/phases.md`、`references/bug-fix.md`、`skills/flowkit/SKILL.md`**：
  - 新增跨 CLI 子 Agent 工具映射约定：CodeBuddy / Claude Code 使用 `Agent` + `resume`，Codex CLI 显式调用 `spawn_agent` 创建对应角色并使用 `followup_task`（或 `send_message`）复用原实例，确保 Codex 下也能正常开启并复用 4 个子代理。
- **`agents/flowkit-analyst.md`、`references/knowledge.md`**：
  - 明确 Flowkit 共享知识库（`knowledge/`，唯一读写沉淀位置）与业务仓库自带参考文档（如 `.docs/llm-knowledge/`，严格只读、按需可选参考 `meta.yaml` / `overview.md`）的职责边界，并写死冲突优先级：`当前 worktree 真实源码 > Flowkit 共享知识库 > 仓库自带参考文档`。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.9 - 2026-12-22

### 变更

- **`agents/flowkit-analyst.md`**：在 P1 调研步骤中内置渐进式项目知识库查阅约定（若仓库存在 `.docs/llm-knowledge/overview.md`，先读 `overview.md` 定位业务域再按需读对应 `meta.yaml` 与域文档），替代外部 `kb-query` Skill 且仅在调研阶段按需触发。
- **`agents/flowkit-implementer.md`**：内置低版本 WebView CSS 兼容要点（优先复用项目样式，避免 `gap`、`:has()`、`dvh`/`svh`、`inset`、`aspect-ratio` 等语法），明确 P3 不额外加载外部知识库/图谱类 Skill。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.8 - 2026-12-21

### 变更

- **`references/cross-cutting.md`、`references/phases.md`、`agents/flowkit-implementer.md`、`agents/flowkit-analyst.md`、`skills/flowkit/SKILL.md`、`skills/fk-next/SKILL.md`**：
  - 新增「方案文档分级原地同步铁律」：明确补充正式接口、需求范围/口径变化、改动文件或核心逻辑变化等实质变更必须同步更新 `plan.md`（及按需 `apidoc.md`），纯样式/文案微调或修小 bug 不强制更新；
  - 授权 `flowkit-implementer` 在 P3 实质变更改完代码后顺手原地 `Edit` 同步 `plan.md` 与 `apidoc.md`（大变更退回 P2 时仍由 `flowkit-analyst` 执笔），同时保持 `task.json` / `verification.md` / `self-test.json` 写边界不变；
  - 明确原地替换规范：严禁只在顶部/底部追加“补充说明”而保留下文过时的拟定接口、旧改动清单或已解决的待确认项。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.7 - 2026-12-21

### 变更

- **`references/phases.md`、`references/cross-cutting.md`、`skills/flowkit/SKILL.md`、`skills/fk-next/SKILL.md`**：
  - 补齐与 `analyst` 对称的主会话轻量化硬禁令：`flowkit-implementer` 返回后，主 Agent 必须直接信任并转述其汇报的改动清单与诊断结果，严禁重跑 `eslint` / `git diff` / 单测、严禁读业务源码二次核对或手写临时验证脚本，直接停在 P3 等用户确认；
  - 明确 P3 阶段主 Agent 与 `flowkit-implementer` 默认不自动执行目标仓库规则触发的 `graphify update`、知识图谱/索引重建、全量构建等耗时后置命令（仅用户明确要求时执行）。
- **`agents/flowkit-implementer.md`**：约束中明确不自动跑 `graphify update` 等后置耗时命令；输出报告要求附带实际执行的 lint/诊断命令及结果，便于主 Agent 零复核直接转述。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.6 - 2026-12-18

### 变更

- **`references/phases.md`、`references/cross-cutting.md`、`skills/flowkit/SKILL.md`、`skills/fk-next/SKILL.md`**：
  - 移除 P3 开发/调整完成后自动推进 P4 并启动 `flowkit-reviewer` 的行为；改为每次代码改动完成后一律停在 `P3-implement` 汇报改动与诊断结果，提供「① 确认进入 P4 统一静态审查（推荐）/ ② 跳过静态审查直达测试或收尾 / 继续提调整意见」三路选择；
  - 明确仅在 P4 统一审查自身查出阻断项修复后才自动 `resume` 原 `flowkit-reviewer` 增量复审闭环；若 P4 后用户主动提出新代码调整，先退回 P3 修改完仍停下汇报不自动抢跑审查。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.5 - 2026-12-18

### 变更

- **`references/cross-cutting.md`**：新增 §6「同会话子 Agent 单实例复用铁律」，明确同一主会话内四个角色默认各只开 1 个实例，后续调用同角色必须传 `resume` 复用并界定仅有的三种新建例外（报错/爆窗、用户显式要求、跨主会话）。
- **`references/phases.md`、`skills/flowkit/SKILL.md`、`skills/fk-next/SKILL.md`、`references/bug-fix.md`**：将开发调整重构、P4 多轮复审、阻断项返工与复测统一升级为强制传 `resume` 复用原实例，原生响应平台自动附带的 `[本会话已有子 Agent 映射 ...]` 提示。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.4 - 2026-12-18

### 变更

- **`agents/flowkit-analyst.md`**：工具白名单增加 `Write, Edit, ViewImage`（写权限严格限定在 `<任务目录>` 下的 `plan.md`、`apidoc.md`、`knowledge-draft.md`，严禁修改业务仓库文件）；调研完成后直接落盘方案文档，仅向主 Agent 回传 25~45 行精简要点摘要与待确认项；新增被主 Agent `resume` 唤醒续聊时的答疑与局部 `Edit` 修订规范。
- **`references/phases.md`、`skills/fk-start/SKILL.md`、`skills/flowkit/SKILL.md`**：
  - 新增主会话轻量化铁律（P0/P1 不批量 `ViewImage` / 不深度翻业务源码，拿到 `analyst` 摘要后不重复核对源码）；
  - 确立 G1 讨论与局部返工的 `Agent({ resume: "<agentId>" })` 续聊约定，并原生响应平台发出的 `[定向续聊子 Agent: ... | Agent ID: agent-xxx]` 零重读透传指令。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.3 - 2026-12-16

### 新增

- **标准接口契约模板 `templates/apidoc.md`**：采用「顶部原始文档在线链接 + 接口速查总表（含前端封装位置与实测核对状态）+ 增量优先变更明细（新增全量 / 修改仅列变更 / 前端不改仅总表留一行）+ 避坑与枚举速查」结构，严禁混入前端 UI 交互建议。

### 变更

- **`agents/flowkit-analyst.md`、`references/phases.md`、`references/task-layout.md`、`scripts/flowkit.mjs`**：支持 P1 调研按需产出 `apidoc.md`（纯样式/文案需求不预置空文件），`flowkit.mjs status` 返回 `files.apidoc` 路径。
- **平台 `server/src/routes/flowkit-docs-routes.js`**：将 `apidoc.md` 注册为可选标准文档（存在时展示中文「接口文档」Tab，不存在时不显示空 Tab；向后兼容旧 `apidoc-*.md`）。
- **同步文档**：更新 `USAGE.md`、`VERSION.md` 与两处 `plugin.json`。

## 0.5.2 - 2026-12-16

### 新增

- **通用模板 `templates/verify-env.md`**：定义私有知识库 `knowledge/verify-env.md` 的标准结构（集群映射、Prod→Pre 改写、后台同根域复用、H5 根域 Cookie 注入与默认自测参数）。

### 变更

- **`references/verification.md`、`skills/fk-test/SKILL.md` 与 `agents/flowkit-tester.md`**：
  - 接入 `<knowledgeDir>/verify-env.md` 前置读取，支持 TAPD 缺陷链接模式与本地代码路由模式双路自动推导目标 URL；
  - 明确后台同根域共享登录（未登录打开跳板页人工完成验证码接力）与 H5 根域 Cookie 零人工自动注入（四级 UserID/租户取值优先级）两套标准登录引擎。
- **H5 强制 CDP 移动端模拟、默认不截图省 Token 与需求工作区截图规范**：在 `references/verification.md`、`skills/fk-test/SKILL.md`、`agents/flowkit-tester.md`、`references/bug-fix.md` 与 `USAGE.md` 中新增 H5 强制 `page.cdp()` 移动端模拟代码模板；将浏览器实测默认改为不截图（纯文本 DOM 快照 + 接口 + 控制台零报错取证，Pre-flight 确认时可选开启截图，遇报错或接口返回异常需定责留证时选择性截 1~2 张关键图存 `<需求工作区根目录>/.wtm-screenshots/`，禁用 `ego-shots`）；平台 `/api/flowkit/asset` 与 `FlowkitDocsPanel.jsx` 同步支持工作区白名单图片渲染及历史截图兼容预览。
- **重构 `templates/修复轮次.md`**：最顶部新增「一、本轮修复总览」表与「未解决/遗留问题」，正文保留来源现象、归属与根因、改动文件表、验证与回归，禁止照抄大段 TAPD 原始 HTML 及多节重复描写。
- **同步文档与增量沉淀**：`profiles/_template.md` 新增项目类型、本地端口与常用验证路由表；`flowkit-tester` 自动将未登记的新项目端口/路由与新集群域名纳入收尾候选；同步更新 `references/knowledge.md`、`references/task-layout.md` 与 `USAGE.md`。

## 0.5.1 - 2026-12-16

### 变更

- **优化 `skills/fk-test/SKILL.md` 与 `references/verification.md`**：
  - 新增主 Agent 前置 Pre-flight 就绪检查流程：访问本地开发地址时探测端口监听与进程归属 worktree 目录（未起二选一、占错目录强制告警拦截），并将工具推荐、本地服务状态、测试账号打包为一次确认后再派发 `flowkit-tester`；
  - 调整浏览器工具默认策略：需登录态业务站优先推荐 `ego-browser`（先执行 `ego-browser skill`），纯免登/隔离场景推荐 `Playwright MCP`；
  - 规范登录态失效挂起接管流程（`LOGIN_REQUIRED`，保持窗口打开、三选一人机接管、禁止乱填密码与死循环重试）。
- **增强 `agents/flowkit-tester.md` 取证与汇报闭环**：
  - 明确用例文档全量覆盖、可测项全走浏览器实测、难造数异常走代码走查/标待验证；
  - 浏览器实测写 `✅ 通过` 强制核对“页面截图 + 真实接口请求响应 + 控制台无新增 JS 报错”三件套；
  - 中途遇到 `❌ 未通过` 不中断剩余独立用例，全部跑完一次性汇总交由用户决定是否打回修复。
- **同步模板与使用文档**：修复 `templates/测试用例与自测结果.md` 过期头部注释，在 `profiles/_template.md` 补充 `ego` Profile 字段，并同步更新 `USAGE.md`（含浏览器验证完整流程图）。

## 0.5.0 - 2026-12-16

### 新增

- **独立测试角色 `agents/flowkit-tester.md` 与 `/fk-test`（`skills/fk-test/SKILL.md`）**：支持 `docs-only`（仅生成用例与 `self-test.json` 自测卡片，严禁开浏览器）与 `with-browser`（含已授权 `Playwright MCP` / `ego` 实测留证）双模式，同时服务需求任务（`requirement`）与缺陷修复轮次（`bug`），纳入 `install.mjs` 自动部署清单。

### 变更

- **解耦 P2 技术方案与测试用例生成**：`P2-plan` 仅聚焦完整技术方案 `plan.md`（G1 只确认技术方案）；`flowkit.mjs` 新建需求任务时不再预置空白 `测试用例与自测结果.md`，改由运行 `flowkit-tester` / `/fk-test` 时按模板按需生成；平台需求快照新增抄取 `requirementUrl`。
- **统一开发/修复完成后的「测试三选一」分叉**：`P4-selfcheck` 静态审查通过后及 `/fk-fix` 静态验证完成后，均提供三选一（① 直接跳 `P6-wrapup` 收尾或 `fix-close`；② 派 `flowkit-tester` 跑 `docs-only`；③ 派 `flowkit-tester` 跑 `with-browser`）。
- **四角色职责重划**：`flowkit-analyst`（单/多项目常规需求默认派出，专注代码调研与完整技术方案起草，不再写用例）、`flowkit-implementer`（实现与修阻断项）、`flowkit-reviewer`（剥离原 P5 验收，纯做 P4 只读静态审查）、`flowkit-tester`（独立测试与自测文档）。
- **交互轮次瘦身与规则文件隔离**：唯一匹配平台需求时直接汇报推进；P1 开场强制确认项目画像（已有画像确认沿用，无画像当场起草确认）；移除 P1 尾声重复复述确认；P6 知识库候选改为单次编号清单打包确认；精简 `cross-cutting.md`、`phases.md`、`knowledge.md`、`platform-link.md`，并将 `verification.md`、`self-test.md`、`bug-fix.md` 标记为按角色/子命令隔离加载。

## 0.4.1 - 2026-12-14

### 变更

- **`/fk-fix` 改为静态优先定位**：更新 `skills/fk-fix/SKILL.md` 与 `references/bug-fix.md`，去掉“先开浏览器复现”的前置要求；优先通过代码和接口文档定位根因与归属，修完默认静态验证 + 更新 `self-test.json` 后汇总确认。
- **浏览器工具全局使用边界**：在 `references/cross-cutting.md` 与 `references/verification.md` 明确 `ego` 与 `Playwright MCP` 仅在 P1 需求分析阶段开放；P1 之后所有阶段及 `/fk-fix` 全程默认禁止擅自启动，启用前必须用统一提问格式征得用户同意。

## 0.4.0 - 2026-12-14

### 新增

- **`flowkit.mjs handoff`**：支持 `handoff [<任务ID>] [--cwd <目录>] [--markdown]`，按工作目录反查关联任务并生成精简交接上下文。
- **`/fk-handoff` skill**：新增 `skills/fk-handoff/SKILL.md` 并纳入 `install.mjs` 自动部署清单，引导旧会话沉淀临场笔记 `handoff.md` 后交接给新会话。
- **MCP 工具扩展**：`ai-tools/mcp-server/index.js` 新增 `list_flowkit_tasks` 与 `get_flowkit_handoff`。

## 0.3.0 - 2026-12-10

### 新增

- **结构化自测信息 `self-test.json`**：新增 `templates/self-test.json` 与规范 `references/self-test.md`。`flowkit.mjs` 在 `create`（需求任务与独立缺陷任务）及 `fix`（老任务开修复轮次）时自动生成骨架，`status` 的 `files` 返回 `selfTest` 路径。
- 平台「需求文档」页新增「自测信息」交互式卡片 Tab：支持一键打开 URL、一键复制账号/租户/路径、敏感凭据默认掩码隐藏与切换显隐、按轮次分组的核心自测要点（含页面内临时勾选）。任务进入验收/待确认/已完成且 `self-test.json` 存在时自动排第一位并默认选中。

### 变更

- **分阶段填充与多轮合并**：需求任务在 P2 预填骨架、P5 补齐实测入口与账号；缺陷修复在验证完成后合并去重入口/账号并追加新一轮核心自测要点。
- **敏感凭据规则调整**：密码、Token、Cookie 允许在用户明确同意后写入 `self-test.json` 与知识库项目画像（禁止静默写入；用完即失效的验证码仍不写入）。
- 顺带清理 `skills/flowkit/SKILL.md` 与 `references/cross-cutting.md` 中旧版缺陷流程的残留口径。

## 0.2.2 - 2026-12-09

### 变更

- 缺陷验证的环境与账号按“任务内记录 → 知识库画像 → 问用户”取；独立缺陷任务直接读画像。
- 地址不通、登录失效、租户不对时先探测一次，再用统一提问格式让用户三选一（自己验证 / 用户登录后继续 / 提供登录方式）。
- 用户临时提供的账号、密码、扫码、验证码只用于当次，不写文件；可询问是否把账号和登录方式记入知识库，密码、验证码、Cookie 永不写入。用户自己验证的结果记为“用户实测”，未回报写“待验证”。

## 0.2.1 - 2026-12-09

### 变更

- 缺陷定位前先读任务已有资料：`input.md`（澄清结论、测试约定、涉及项目、原型链接）、`plan.md`（方案、接口表、影响面）、接口文档副本、用例与自检、同需求上一轮修复文件；环境、账号、复现路径直接沿用，不重复问。文档与现场不一致以现场响应为准。

## 0.2.0 - 2026-12-09

### 变更

- **缺陷修复改为轻量流程**：不再复用七阶段和 G1/G2，一轮只写一个 `修复-第N轮.md`（缺陷、归属、根因、方案、改动、验证、TAPD 回写），不往 plan、用例、verification 写轮次小节；需求任务阶段和 Gate 不变。
- **轮次状态独立**：`roundList` 每轮带 `status`（locating / fixing / verifying / awaiting-confirm / done）；新增 `fix-status`、`fix-close --confirm`，`advance` 到 done 时自动收口未结束轮次。
- **归属判定能自证就直接判**，判不出才取证并问用户；判为后端只交报告，不改代码、不做防御性兼容。
- **独立缺陷任务瘦身**：只生成 `task.json`、`input.md`、`修复-第1轮.md`，不预置方案/用例/自检/知识库候选模板。
- **复杂缺陷先给方案**：改 3 个以上文件、跨端、接口字段、共用组件、多条根因不同、有多种改法时先确认方案。
- 部署后校验三处版本号一致。

### 迁移

- 金币需求第 2 轮（B1–B3）原分散在 input、plan、用例、verification 的内容已合并为 `修复-第2轮.md`，原轮次小节删除、`input.md` 留索引，轮次标记完成。

## 0.1.0 - 2026-12-04

### 新增

- 插件清单 `plugin.json`，以及仓库根目录的插件市场清单。
- `skills/flowkit` 流程入口和四个命令 skill。
- `flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer` 三个角色。
- `references/`：横切规则、阶段说明、任务目录与命令、验收分级与测试用例、代码审查、Figma、平台关联、项目画像、经验。
- `templates/`：输入、方案、测试用例与自测结果、自检记录模板；`profiles/_template.md` 项目画像模板。
- `scripts/flowkit.mjs`：初始化、建任务、关联需求、查看状态、推进、返工、Gate、验收等级、手工登记项目路径、刷新快照。

### 变更（发布前）

- 命名调整：最初的 `wf-*` 先统一为 `flowkit-*`，随后四个命令 skill 再改为短前缀 `fk-start`、`fk-status`、`fk-next`、`fk-done`（少打字），入口 skill 保持 `flowkit`，角色保持 `flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`；`install.mjs` 的部署名单同步。
- 每个任务都生成 `测试用例与自测结果.md`（`create` 多复制一个模板）。原先“完整测试用例文档只在 L2 或用户要求时写”的决定改为“每个任务都写”。
- `plan.md` 的“验收清单”和 `verification.md` 的“浏览器验收”表并入用例文档；`verification.md` 改为自检记录，新增代码审查问题表。
- `input.md` 新增“测试安全约定”。
- `status` 返回 `files`（四个任务文件的完整路径）。
- P4 增加“代码审查”必做项，规则见 `references/code-review.md`；`flowkit-reviewer` 承担审查，`flowkit-implementer` 承担修复。
- G1 确认内容从“方案”扩展为“方案和用例”；G2 必须逐条列出待验证、未通过、遗留问题和建议类审查问题。
- 环境信息改为在浏览器验收时向用户要一次后填入用例文档头部，不再取自项目画像。
- P1 从“调研”扩展为“需求分析与调研”：开始时调用 `grilling` skill 逐轮向用户提问（用户说“不用问，直接做”可跳过；skill 不可用时主 agent 按同样方式提问），结论写入 `input.md` 新增的“需求澄清结论”。注意 `/grill-me` 设了 `disable-model-invocation`，AI 不能自动调用，所以流程里调用的是 `grilling`。
- 去掉“本流程的每个环节都由 flowkit 自己的规则驱动，不把其他 skill 的流程当作本流程的一部分”这条限制（用户要求）：其他 skill 可以按需调用，阶段、确认和产出的归属仍以 flowkit 的规则为准。`cross-cutting.md` 的“第三方 skill”一节改名为“其他 skill 与工具”。代码审查仍用 flowkit 自己的清单，这一条没有动。
- `grilling` 不可用时的提问方式写成和 `grilling` 完全一致的固定格式（`❓ **Q1** - **标题**：问题` 加 `➡️ 推荐答案`，编号跨轮连续），此前只写了原则没有写格式。
- 安装脚本重做 flowkit 部署：`--deploy-flowkit` 改为“完整插件副本到 `~/.codebuddy/flowkit` + skill 到用户级 skills + 角色到用户级 agents”，并把 skill 和角色里的 `${CLAUDE_PLUGIN_ROOT}` 替换成副本目录；新增 `--deploy-flowkit-only` 只部署 flowkit。
- **统一提问格式**：`cross-cutting.md` 新增“向用户提问的格式”，任何阶段向用户提问都用 `❓ Q - 标题：问题` 加 `➡️ 推荐答案`，编号在一次对话内跨阶段连续，换新会话从 Q1 重新开始。原先只有 P1 有格式，确认方案、确认验收等都是普通列表。G1、G2、环境信息、三轮修不完的报告、缺失信息全部改为这个格式。
- **知识库**：任务目录下新增 `knowledge/`（`INDEX.md`、`profiles/<项目名>.md`、`lessons/<类别>.md`），所有任务共用，规则见新增的 `references/knowledge.md`。
  - `flowkit.mjs`：`init`、`create`、`status` 自动建骨架（老任务目录也会补上），`status` 返回 `knowledgeDir`。
  - 任务中发现的候选写进任务目录的新文件 `knowledge-draft.md`（`create` 生成，`files.knowledgeDraft`），P6 逐条向用户确认后才入库。
  - P1 开始时按三层读知识库并用一句普通汇报说明参考了哪些。
  - 删除插件目录里的 `references/lessons.md`：原先经验和画像写在插件目录里，部署时会连着经验一起被覆盖。
  - 项目画像从插件的 `profiles/` 迁到知识库的 `profiles/`；插件目录只留 `profiles/_template.md`。第一次在某个项目上使用时，P1 调研后当场向用户确认建立画像。
- **测试账号与登录方式**：用例文档头部新增“测试账号”块，浏览器验收用到的账号按租户 ID、客户 ID、登录用户 ID、登录账号、身份或角色、登录方式、信息来源记录；步骤里引用账号标签，结果的“实际”栏记当次 ID 值。不记密码、令牌、Cookie、验证码。
- 环境信息改为“先从知识库里该项目的画像取并预填，浏览器验收时再用统一提问格式请用户确认或补充”，取代之前“每次向用户要一次后只在任务内沿用”的做法。
- **缺陷修复分支**：新增命令 skill `fk-fix`（`/fk-fix`）与规则 `references/bug-fix.md`、缺陷输入模板 `templates/input-bug.md`、修复说明模板 `templates/修复说明.md`。
  - `task.json` 新增 `taskType`（requirement / bug）与 `bugSeverity`（致命 / 严重 / 一般 / 轻微）；`create` 支持 `--type`、`--severity`，新增 `set <任务ID> bugSeverity <等级>`；bug 任务的 `input.md` 由缺陷模板生成（文件名不变）。
  - P1 改为“复现与定位”：先复现留证据，按四类证据（接口、渲染、报错、数据）判定前端/后端；简单缺陷可只说明依据，复杂或判不出来必须自己实测取证，至少三类验证后仍判不出才列待确认清单并停在 P1。**每次进 P2 前要用户确认归属**。
  - P2 必须写回归范围（简单缺陷可写“无回归影响”+理由；共用组件、接口字段、布局样式至少 1 条 `R` 组回归用例）；P5 必须走通复现路径 + 回归用例；P6 生成 `修复说明-第N轮.md`，不自动写 TAPD。
  - 硬规则：归属未定或判定为后端时禁止防御性兼容改动，P4 审查列为阻断项；判定为后端默认不改后端代码，只交付证据与建议修法，G2 要用户接受“本次不修”。
  - 缺陷等级影响默认验收等级：致命/严重 L2，一般/轻微 L1，共用组件/布局/样式一律 L2。
  - **同一需求只有一个任务**：`task.json` 增加 `roundList`，新增 `fix <任务ID>` 在已有需求任务上开缺陷修复轮次（回到 P1、作废 G1/G2、历史记轮次）；新增 `find --requirement` 按平台需求查已有任务；`create` 发现同需求已有任务时拒绝（`EXISTING_REQUIREMENT_TASK`），`--standalone` 才建独立缺陷任务；`fix --from` 吸收先建的独立缺陷任务。`fk-fix` 改成“先查再开轮次”，`fk-start` 建完任务后提示归并同需求的独立缺陷任务；修复说明按轮命名 `修复说明-第N轮.md`。

### 修复

- **安装脚本只复制 `SKILL.md`，导致不装插件时 flowkit 无法运行**：原逻辑只把 `skills/` 下的文件夹拷到用户级 skill 目录，`SKILL.md` 依赖的脚本、规则、模板都没有部署，路径变量也不会被替换，AI 读得到流程但跑不了 `init`、`create`、`advance`。按上面的新部署方式修复；`README.md` 和 `USAGE.md` 删掉了“手动复制 skill 文件夹即可用完整流程”的错误说法。
- 需求分析阶段从不使用逐轮提问：flowkit 原规则是“不把其他 skill 的流程当作本流程的一部分”，没有任何一步会调用 `grilling`；见上面的变更。
- 返工到 Gate 所在阶段本身时，原逻辑用 `>` 判断，导致该 Gate 不会被作废；改为 `>=`。
- 返工回到受门控阶段后仍可直接向前推进，绕过重新确认；增加“当前阶段门控未确认时禁止前进”，并在 `nextStep` 返回 `blockedGate`。
- `fk-start` 初始化改为先 `init --print-only` 给出建议位置，用户确认后才创建目录。

### 文档

- 新增 `HANDOFF.md`：目标、决策、实现清单、实测结果、未验证项、下一步和修改注意事项。
