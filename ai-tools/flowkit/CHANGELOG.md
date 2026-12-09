# 变更日志

本文件记录技术层面的变更。面向使用者的版本说明见 `VERSION.md`。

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
