# flowkit 交接文档

> 用途：把“为什么要做 flowkit、讨论后定了什么、现在做到哪、还剩什么”交接给另一个对话窗口继续修改。
> 先读本文件，再读 `README.md`、`skills/flowkit/SKILL.md`，最后按需读 `references/`。
> 生成时间：2026-12-04。

---

## 1. 目标

把“接到一个前端需求 → 调研 → 出方案 → 开发 → 自检 → 验收 → 沉淀”固定成一套可复用的工作流，要求：

- 通用：不绑定某个业务项目，也不绑定某一种 agent。
- 可交接、可断点续做：换会话能接着做。
- 有硬门控：方案没确认不写代码，验收没确认不收尾。
- 可给团队用：插件 + 共享规则，能通过 git 分发。
- 不碰 git 提交、合并、部署。

## 2. 背景

第一版做成单个 skill（`live-requirement-workflow`），被判定“不够通用”：把惠康需求的路径、租户、字段写死，且只停留在个人使用。随后参考了两个仓库：

| 来源 | 借鉴 | 不照搬 |
| --- | --- | --- |
| [harnessflow](https://github.com/JayCJP/harnessflow) | 阶段契约、硬门控、状态可恢复、Figma 硬门控、平台/多仓库关联思路 | 完整插件脚本体系、dev-pass、hooks、完整 KB、Git/MR/部署 |
| [frontend-workflow](https://github.com/deoemsweb/frontend-workflow) | 单一 skill 做路由 + `references/` 按需加载、人工 Gate、只读检查角色 | 6–8 个 Gate、OpenSpec/多 agent 必选、TAPD 全流程 |

第一版 skill 已删除，由本插件替代。

## 3. 已确认的决策

### 3.1 形态与分发

- 做成**插件**：`flowkit`，内含 1 个路由 skill、4 个命令 skill、3 个角色 agent。
- 不引入 hooks；门控靠状态脚本和流程约定。
- 第一版**不含** git 提交、合并、部署；敏感操作每次由用户单独确认。
- 源码放在 worktree-manager 仓库：`ai-tools/flowkit/`，与已有 `skill/`、`mcp-server/` 并列；**不用子模块，不另起仓库**。
- 安装方式（2026-12-04 更新）：**用安装脚本** `node ai-tools/install.mjs --deploy-flowkit-only`，把完整插件副本部署到 `~/.codebuddy/flowkit`、5 个 skill 到 `~/.codebuddy/skills/`、3 个角色到 `~/.codebuddy/agents/`，并把 skill 和角色里的 `${CLAUDE_PLUGIN_ROOT}` 替换成副本目录。仓库根的插件市场清单当前不存在，“作为插件安装”暂不可用。**只复制 `SKILL.md` 是不完整的**（见第 5 节第三轮回归）。

### 3.2 通用性

- 流程规则不写死任何项目。
- 项目差异放项目画像里（2026-12-04 起：任务目录下的 `knowledge/profiles/<项目名>.md`，见 3.14）；插件目录只提供模板 `profiles/_template.md`，不往里写画像。
- 任务记录不放进业务仓库，也不进任何 git 仓库。

### 3.3 主流程

```
P0 登记输入 → P1 需求分析与调研 → P2 方案 → G1 → P3 开发 → P4 自检 → P5 验收 → G2 → P6 文档与经验沉淀 → done
```

- **P1 需求澄清（2026-12-04 用户要求加入）**：调研之前先调用 `grilling` skill 逐轮向用户提问，直到没有新的待决问题，结论写入 `input.md` 的“需求澄清结论”。用户说“不用问，直接做”可跳过；skill 不可用时主 agent 按**完全相同的固定格式**提问，格式定义在 `cross-cutting.md` 的“向用户提问的格式”（2026-12-04 起全阶段通用，见 3.13）。用户手敲的 `/grill-me` 设了 `disable-model-invocation`，AI 不能自动调用，所以流程里调的是 `grilling`。
- **其他 skill（2026-12-04 用户要求）**：去掉“不把其他 skill 的流程当作本流程的一部分”这条限制，其他 skill 可以按需调用；阶段、确认和产出的归属仍以 flowkit 的规则为准。代码审查仍用 flowkit 自己的清单（3.10 的决定没有动）。
- **G1**：方案和测试用例确认后才允许写代码；确认后用例编号冻结。
- **G2**：验收确认后才允许收尾。待验证、未通过、遗留问题和建议类审查问题必须逐条列给用户，用户明确接受才能确认。
- 返工：`advance --to <更早阶段>`，会自动作废受影响的 Gate，必须重新确认才能继续。
- 第一版只有主流程；Bug 修复/TAPD、接口定义生成为第二版，且**从零写规则**，不引用已安装的 harness 系列 skill。MCP 工具本身可以使用。

### 3.4 验收分级

| 等级 | 触发 | 做什么 |
| --- | --- | --- |
| L0 | 逻辑、参数、局部小改 | lint + 代码审查 + 用例按代码走查下结论 |
| L1 | 样式微调、不动布局 | L0 + 视情况截图 |
| L2 | 用户明确要求、Figma 还原、新页面/大布局、定位/拖拽/弹层、跨组件 | 浏览器实测（DOM/计算样式/请求体/截图） |

- L2 默认用 **Playwright MCP**（团队都能装）。
- 复杂任务或用户声明验收时，**先问用户是否用 ego**，同意才用。

### 3.5 Figma

- 只有用户给出 Figma 链接才启用硬门控：读节点、记规格、导出素材、截图对照。
- 没给链接就跳过，不强制每个任务都走设计稿。

### 3.6 任务存储（与项目解耦）

- 初始化时**选择一次**任务目录，之后不改；换位置必须用户明确同意并 `--force`。
- 默认建议：worktree-manager 数据目录下 `flowkit/`（当前本机是 `D:\softwares\worktree-manager\flowkit`）。
- **用户本机的实际位置**：`D:\project\lcc-github\worktree-manager\flowkit-records`（用户第一次使用时自选，2026-12-04 从 `flowkit` 改名为 `flowkit-records`，与记录仓库同名）。已改造成主仓库的子模块，远程是记录仓库 `git@github.com:dreamChaser-lcc/flowkit-records.git`（私有），见 3.16。
- 平台未启动时建议 `~/.flowkit/workspace`。
- 位置指针：`~/.flowkit/config.json`。
- 任务目录结构：`tasks/<任务ID>/{task.json,input.md,plan.md,测试用例与自测结果.md,verification.md,knowledge-draft.md}`，以及所有任务共用的 `knowledge/`（见 3.14）。
- 状态只由 `scripts/flowkit.mjs` 修改，AI 不手改 `task.json`。

### 3.7 与 worktree-manager 平台的关系

- **软关联 + 快照**：建任务时可从平台需求抄一份快照（需求ID、标题、分支、项目、主仓库、worktree 路径、git 远程地址）。
- 快照写入任务文件后，读取不再依赖平台。删除平台需求不会删除 flowkit 任务；任务记录仍可读。
- 平台没启动或需求不存在：退回手工登记项目路径。
- 不自动在平台创建需求（平台要求分支名必须由人提供）。
- 只调用平台 GET 接口，不调用删除/修改类接口。
- 工作流兼容“每个需求一个新 worktree”：项目身份用主仓库/git 远程地址，代码位置按任务快照记录，不依赖固定路径。

### 3.8 其他

- 插件名 `flowkit`；市场名 `worktree-manager-marketplace`；版本 `0.1.0`。
- 命名（2026-12-04 第二次调整）：入口 skill 是 `flowkit`（与插件同名）；四个命令 skill 用短前缀 `fk-start`、`fk-status`、`fk-next`、`fk-done`，目的是手敲命令时少打字；三个角色保持全称 `flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`。插件名、`~/.flowkit`、`flowkit.mjs`、任务目录下的 `flowkit/` 都不动。历史：最初是 `wf-*`，先统一为 `flowkit-*`，再按用户要求把命令缩成 `fk-*`。
- 安装（见 3.1）：用 `install.mjs --deploy-flowkit-only`，完整副本到 `~/.codebuddy/flowkit`、skill 和角色到用户级目录。“手动复制 skill 文件夹”已被证实是不完整的，不再是安装方式。
- 共享内容：规则和模板随插件仓库走，用合并请求维护；项目画像、经验、验收环境在任务目录的 `knowledge/` 里（见 3.14），不进插件目录。

### 3.9 测试用例文档（2026-12-04 确认）

- **每个任务都写用例**，L0 也写。取代原先“完整测试用例文档只在 L2 或用户要求时写”的决定。
- 文档是任务目录下的 `测试用例与自测结果.md`，五部分：头部信息、访问路径、测试用例、自测结果、发现的问题与说明。
- **只放任务目录**，不往业务项目的 `.codebuddy` 下写，也不进任何仓库。
- 写入时机：头部占位、安全约定、访问路径（只写路由）、测试用例在 P2 写，G1 时和方案一起确认；画像里已有的环境信息 P2 就先填，浏览器验收（L1/L2）开始时用统一提问格式请用户确认或补充，并把访问路径补成完整 URL；自测结果和发现的问题在 P4、P5 回填。
- 测试安全约定来自用户在需求里说的限制，P0 记入 `input.md`；用户没说写“无”，AI 不编。
- 最低覆盖：每条改动清单至少 1 条用例；改到接口必须补空数据、接口失败、无权限；改到交互必须补反向操作。
- 分组编号：按“项目 → 页面或功能模块”分组，字母加序号；G1 后编号冻结，新增追加新编号，作废标“作废”不删除。
- 结果只有四种：通过、未通过、待验证（必须写原因）、不涉及。“注入数据”写在“实际”一栏。
- L0 的用例：代码能确认的用“文件路径:行号”作证据并注明“代码走查”；必须实测才能确认的写待验证，原因“需浏览器实测”，G2 时由用户决定接受还是调高等级。
- 环境信息只写定位信息（地址、租户、客户、手机号），不写密码和令牌。环境信息和测试账号的来源与确认流程见 3.14、3.15。
- `plan.md` 的“验收清单”和 `verification.md` 的“浏览器验收”表并入这份文档，不重复维护。

### 3.10 代码审查（2026-12-04 确认）

- P4 必做，所有验收等级都做；清单在 `references/code-review.md`，由 flowkit 自己定义，**不引用 `cr` skill 或 harness 的 `code-reviewer`**。
- 审查清单：正确性和边界、符合已确认的方案、项目画像和项目规范、影响面、残留调试代码、命名和样式。规范依据是项目画像和项目规则文件，插件不内置项目规范。
- 小任务主 agent 自审；中大型任务 `flowkit-reviewer` 只读审查，阻断问题交回 `flowkit-implementer` 修。
- 严重程度只有“阻断”和“建议”。阻断清零才能进验收，修复在 P4 内完成，不回退阶段。
- 修完只重审改动的文件，最多三轮，三轮后仍有阻断问题停下来向用户报告。
- 建议类问题不强制修，G2 时列给用户。
- 问题写入 `verification.md` 的代码审查表。

### 3.11 两份记录的分工

| 文件 | 回答的问题 | 内容 |
| --- | --- | --- |
| `测试用例与自测结果.md` | 需求做对了没有 | 环境、测试账号、用例、每条用例的结果、发现的问题 |
| `verification.md` | 代码本身有没有问题 | 诊断结果、代码审查问题表、未验证项 |

`status` 命令返回 `files`，含任务文件的完整路径，以及 `knowledgeDir`；`/fk-status` 汇报时打印两份记录和知识库的路径。

### 3.12 本版不做

- 单元测试：曾讨论“有条件纳入”，最终定为这一版不做。业务项目（如 `vzanlivemobile`）没有测试框架，纳入意味着往业务仓库引入框架和依赖。
- e2e 脚本：L2 仍用 Playwright MCP 现场实测加证据，不沉淀脚本。
- 推送用例到 TAPD：留给第二版的 TAPD 分支。

### 3.13 统一提问格式（2026-12-04 确认）

- **任何阶段**只要 AI 向用户提问，都用 `❓ **Q1** - **标题**：问题` 加 `➡️ 推荐答案`，问题措辞成回“是”就等于接受推荐答案。格式定义在 `cross-cutting.md` 的“向用户提问的格式”。
- 覆盖：需求分析、确认方案、确认验收、要环境信息、问缺失信息、三轮修不完时的报告、开发中需要用户决定的事。纯汇报不是提问，用普通格式。
- 编号在一次对话内跨阶段连续；换新会话从 Q1 重新开始。
- 背景：用户用第一个真实任务（金币有效期）时发现，只有需求分析阶段是 `grill-me` 的样式，验收确认是普通编号列表，看不清。

### 3.14 知识库（2026-12-04 确认）

- 位置：任务目录下的 `knowledge/`，所有任务共用（用户选的是“统一知识库”，不是跟任务走）。结构：`INDEX.md`、`profiles/<项目名>.md`、`lessons/<类别>.md`。规则在 `references/knowledge.md`。
- 收三类：项目画像、通用经验（类别：布局与样式、组件与定位、接口与灰度、验证）、验收环境和测试账号（并入项目画像）。
- **入库前用户把关**：任务进行中只把候选记进任务目录的 `knowledge-draft.md`；P6 用统一提问格式逐条问，用户点头的才入库，并注明来源任务编号和日期。没有候选就不硬凑。
- P1 开始时按三层读：`INDEX.md` → 涉及项目的画像 → 按需求关键词匹配的经验；读完用一句普通汇报说明参考了哪些。
- **插件目录不写经验和画像**。原先 `references/lessons.md` 和 `profiles/` 在插件目录里，部署时会连着经验一起被覆盖。
- 存量已迁移：仓库 `lessons.md` 的 13 条 + 真实任务写进部署副本的 1 条，共 14 条，迁到本机 `flowkit/knowledge/lessons/`；部署副本里那条（el-table 固定宽度被全局样式撑满）已保住。
- `flowkit.mjs`：`init`、`create`、`status` 自动建骨架，`status` 返回 `knowledgeDir`。
- 脚本维护边界：`INDEX.md` 和知识库文件由 AI 维护，不受“`task.json` 只能由脚本修改”的限制。

### 3.15 测试账号与登录方式（2026-12-04 确认）

- 浏览器验收（L1/L2）用到的账号记进用例文档头部的“测试账号”块，每个账号一段，带标签（账号 A、账号 B）。
- 记五项加来源：租户 ID、客户 ID、登录用户 ID、登录账号、身份或角色，以及登录方式和每项信息的来源（URL 参数名、接口名或页面位置）。
- 不新增表格列；步骤里引用账号标签，结果的“实际”栏记当次实际用到的 ID 值。
- 登录方式只记描述；不记密码、令牌、Cookie、验证码。
- 环境信息和测试账号的顺序：先从知识库里该项目的画像取并预填，浏览器验收时再用统一提问格式请用户确认或补充；用完作为候选留到 P6 并入画像。
- L0 不做浏览器验收，这一块写“不涉及”。

### 3.16 记录仓库与文档页（2026-12-04 确认）

- **记录放子模块（用户选的是 git 子模块，不是独立仓库）**：`flowkit/` 是主仓库的子模块，远程 `git@github.com:dreamChaser-lcc/flowkit-records.git`（用户确认为私有）。任务记录和知识库都进这个仓库，包括租户 ID、测试手机号、接口文档全文副本（用户明确要求保留复制全文的现有机制，不改）。
- **提交全手动**：子模块的提交和推送由用户自己做，两步——先在记录仓库提交并推送，再回主仓库提交指针。`fk-publish` 这类命令以后再做（用户 Q10 选 A）。
- 改造由助手执行：记录仓库初始化 + 首提交（`bfdc037`）、主仓库 `git rm --cached`、手写 `.gitmodules`、`git add` 记下 gitlink（`160000`）、主仓库本地提交 `d5222d8`、`git submodule init`。**没有推送任何远程**。
- **目录名与仓库名统一为 `flowkit-records`**（2026-12-04 用户决定）：原目录 `flowkit/` 与记录仓库 `flowkit-records` 不同名，且与插件源码 `ai-tools/flowkit/` 撞名。改名时 `git mv flowkit` 被系统拒绝（目录被占用），改为逐个搬子项到新目录、删空旧目录；主仓库提交 `22bf452`（改名）和 `bac0358`（段名统一）。`~/.flowkit/config.json` 的 `workspaceDir` 已用 `init --dir … --force` 更新。`.gitmodules` 现在是 `[submodule "flowkit-records"] path = flowkit-records`。
- **文档页（用户确认“原生页面”）**：平台菜单“需求文档”（放在“需求任务”下面，2026-12-07 前在“任务记录”后面）。侧栏把“任务记录 / 创建 Worktree / Worktree 管理”收进可展开的“Worktree 工具”分组，默认收起，不常用入口不裸露；收起侧栏时分组只显示一个图标。只读展示任务列表（阶段/等级筛选、更新时间倒序）、任务详情（标准五个页签：输入、方案、测试用例与自测结果、自检记录、知识库候选；任务目录里其余文件——接口文档副本、`task.json` 等——按文件名追加在后面，全部可读）、知识库（目录、项目画像、各类别经验）。“在编辑器中打开”按钮复用平台既有编辑器命令。页签过多时换行显示。
- 平台读取任务目录的方式：服务端每次请求读 `~/.flowkit/config.json`，不另存位置；未初始化时页面显示提示，不报错。
- 接口：`GET /api/flowkit/overview`、`GET /api/flowkit/tasks/:taskId`、`GET /api/flowkit/file?path=`、`POST /api/flowkit/open-in-editor`。读取接口只有 GET；打开编辑器是唯一的 POST，只接受任务目录内的路径。
- 安全：路径前缀校验 + `lstat` 判断存在 + `realpath` 二次校验（解析失败也拒绝）；单文件超过 2 MB 不返回。Markdown 用 `marked` 渲染，样式用平台现有 CSS 变量。
- flowkit 侧只改文档（`task-layout.md`、`USAGE.md`），流程规则没动；平台侧新增路由、测试、页面组件、菜单项和一个前端依赖。

### 3.17 缺陷修复（2026-12-06 确认，流程已由 3.18 取代）

- 入口 `fk-fix`；`taskType`、`bugSeverity`、缺陷快照、归属四类证据（接口/渲染/报错/数据）、禁止防御性兼容、后端只交报告、等级影响验收等级——这些决定保留。
- 其它细节（复用七阶段、每次进 P2 前确认归属、`修复说明-第N轮.md` 在 P6 生成、回到 P1 作废 Gate）已被 3.18 取代。

### 3.18 缺陷修复改轻量流程（2026-12-09 确认）

- 不走七阶段：需求任务只记缺陷轮次，阶段和 G1/G2 不变；独立缺陷任务只有 `task.json`、`input.md`、`修复-第1轮.md`，不预置方案/用例/自检/知识库候选空模板。
- 一轮一个 `修复-第N轮.md`（缺陷、归属、根因、方案、改动、验证、知识库候选、TAPD 回写）；不再往 plan、用例、verification 写轮次小节；`input.md` 只留索引。
- 轮次状态 `locating → fixing → verifying → awaiting-confirm → done`；`fix-status` 推进，`fix-close --confirm` 收口；`advance` 到 done 自动收口。
- 归属能自证就直接判（不每轮问）；判不出才取证并问；判为后端只交报告、不改后端代码、不做防御性兼容。
- 复杂缺陷（≥3 文件、跨端、接口字段、共用组件、多条根因不同、多种改法）先给用户确认方案。
- 金币第 2 轮已迁移为 `修复-第2轮.md` 并收口：原分散在 input、plan、用例、verification 的轮次小节删除，`input.md` 留索引。迁移中误删未跟踪的 `修复说明.md`，内容已按上下文完整并入 `修复-第2轮.md`。
- 缺陷定位前先读任务已有资料（`input.md`、`plan.md`、接口文档副本、用例与自检、上一轮修复文件），环境与账号直接沿用；文档与现场不一致以现场为准（0.2.1）。
- 验证环境与账号来源：任务记录 → 知识库画像 → 问用户；失效时三选一（自己验证 / 登录后继续 / 给登录方式），临时凭据不进文件（0.2.2）。
- 版本升 0.2.1；`install.mjs` 部署后校验 `plugin.json`、`VERSION.md`、`CHANGELOG.md` 三处版本一致。

### 3.19 自测信息卡片与凭据规则（2026-12-10 确认）

- 每个任务目录新增结构化文件 `self-test.json`（`templates/self-test.json`，规范见 `references/self-test.md`），需求任务、独立缺陷任务均由 `create` 生成，老需求任务开修复轮次时由 `fix` 自动补齐。
- 包含四块：访问入口列表（`entries`）、环境与测试账号（`accounts`）、测试安全约定与前置条件（`safetyNotes` / `prerequisites`）、按轮次分组的核心自测要点（`checklists`）。
- 分阶段填充与合并更新：P2 预填、P5 补齐实测可用信息；多轮缺陷修复时合并去重入口与账号、追加本轮要点分组。
- 敏感凭据（密码 / Token / Cookie）放宽为**经用户明确同意后可写入 `self-test.json` 与知识库项目画像**（禁止静默写入；平台展示默认掩码隐藏 + 一键复制 + 切换显隐）。
- 平台「需求文档」页新增「自测信息」Tab：任务进入验收/待确认/已完成且存在 `self-test.json` 时自动排在第一位并默认选中，渲染为交互式自测卡片（`FlowkitSelfTestCard.jsx`）。
- 版本升 0.3.0。

## 4. 当前实现

```
ai-tools/flowkit/
├── plugin.json / .claude-plugin/plugin.json   插件清单
├── README.md                                  安装、使用、团队维护
├── USAGE.md                                   使用指南：从安装到跑完一个需求，含流程图
├── VERSION.md / CHANGELOG.md                  版本记录
├── skills/
│   ├── flowkit/                               路由：判断阶段、调度、读规则
│   ├── fk-start/  fk-fix/  fk-status/  fk-next/  fk-done/
├── agents/
│   ├── flowkit-analyst.md                          调研，只读
│   ├── flowkit-implementer.md                      开发
│   └── flowkit-reviewer.md                         代码审查/验收，只读
├── references/
│   ├── cross-cutting.md                       硬规则
│   ├── phases.md                              七阶段细则
│   ├── task-layout.md                         任务目录、状态字段、全部命令
│   ├── bug-fix.md                             缺陷修复：复现、归属判定、后端边界、禁止防御性兼容
│   ├── project-profile.md                     项目画像规范
│   ├── platform-link.md                       平台关联/快照/手工路径
│   ├── figma.md                               Figma 硬门控
│   ├── verification.md                        L0/L1/L2、测试用例规则、环境与测试账号、验收证据
│   ├── code-review.md                         代码审查清单、严重程度、修复流程
│   └── knowledge.md                           知识库：结构、读法、候选入库流程
├── profiles/_template.md                      项目画像模板（实际画像在任务目录的 knowledge/profiles/）
├── templates/{input,input-bug,plan,测试用例与自测结果,verification,knowledge-draft,修复轮次}.md   任务文件模板（修复轮次.md 生成时替换为 修复-第N轮.md）
└── scripts/flowkit.mjs                        零依赖状态脚本（create 按任务类型选输入模板，status 返回类型、等级、文件路径和 knowledgeDir）
```

仓库根曾有（2026-12-04 核对时磁盘上已不存在，只剩暂存区里的旧记录；不是 flowkit 改动删除的，恢复与否待用户决定）：

- `.codebuddy-plugin/marketplace.json`、`.claude-plugin/marketplace.json`：没有它们“作为插件安装”走不通，`README.md` 和 `USAGE.md` 已标为暂不可用
- `ai-tools/install.mjs`：`--deploy-flowkit`（连同 worktree-manager 的 skill 和 MCP 一起部署）、`--deploy-flowkit-only`（只部署 flowkit）

## 5. 已实测

全部在临时目录 + 真实平台只读接口上跑过，测试后已清理。

| 项 | 结果 |
| --- | --- |
| `init --print-only` | 只返回建议目录，不创建文件；建议值为平台数据目录下 `flowkit/` |
| `init --dir` | 创建 `tasks/`、README，写指针；重复 init 返回 `alreadyInitialized` |
| `create` | 生成 `task.json`、`input.md`、`plan.md`、`测试用例与自测结果.md`、`verification.md`；任务ID/标题校验 |
| `status` | 返回 `files`：四个任务文件的完整路径（`input`、`plan`、`cases`、`verification`） |
| 阶段推进 | P0→P1→P2 正常；进入 P3 前必须有 G1，进入 P6 前必须有 G2 |
| Gate 防护 | 未加 `--confirm` 置位被拒；未确认时推进被拒 |
| 返工作废 | P4 返工到 P3 后 g1 变 false，且不能直接推进到 P4；重新确认后才放行 |
| 平台快照 | 用真实需求【惠康优化需求1130】测试：抄到 2 个项目的 worktree 路径和 git 远程地址；`refresh` 可更新 |
| 平台异常 | 需求不存在返回 `NOT_FOUND`；平台未启动返回 `PLATFORM_UNREACHABLE`；`link` 命令可后补关联 |
| 格式/语法 | 5 个 skill 均通过 `quick_validate`；两个脚本 `node --check` 通过 |
| 安装脚本 | `node ai-tools/install.mjs --deploy-flowkit --print-only` 输出正确目标路径 |

### 第三轮回归（安装修复与需求澄清）

2026-12-04，在用户本机实际执行过：

- `node ai-tools/install.mjs --deploy-flowkit-only`：完整副本、5 个 skill、3 个角色共 9 项全部部署成功。
- 部署后的 skill 和角色文件里 `${CLAUDE_PLUGIN_ROOT}` 已全部替换成 `C:\Users\Administrator\.codebuddy\flowkit`；例如 `fk-start/SKILL.md` 第 10 行的脚本路径已是实际路径。
- 副本完整：`references/` 9 个文件、`templates/` 4 个文件、`scripts/flowkit.mjs` 都在。
- 部署后的脚本可运行：`init --print-only` 返回建议目录 `D:\softwares\worktree-manager\flowkit`（平台在运行）；未初始化时 `list` 返回 `NOT_INITIALIZED`。
- `node --check`：`install.mjs`、`flowkit.mjs` 通过。

**背景缺陷（已修）**：用户之前按旧说明安装后，`~/.codebuddy/skills/` 下五个文件夹各只有一个 `SKILL.md`，脚本、规则、模板都没部署，AI 报“找不到脚本和 references”，`init`/`create`/`advance` 全部跑不了。原因是旧安装脚本只复制 `skills/` 目录，而 `SKILL.md` 依赖插件目录下的其他部分；当时的文档还写着“手动复制 skill 文件夹就能用完整流程”，这是错的。

### 本轮修掉的两个缺陷

1. `resetGatesForRework` 原来用 `>`，返工到 Gate 所在阶段本身时不会作废确认；改成 `>=`。
2. 返工回到 P3 后仍可直接推进到 P4，绕过重新确认；改为：当前阶段门控未确认时禁止向前推进，并在 `nextStep` 里返回 `blockedGate`。

### 第二轮（用例文档与代码审查）回归

2026-12-04，在仓库内的临时目录用独立的 `FLOWKIT_CONFIG` 跑过，测试后已清理：

- `node --check`：`flowkit.mjs`、`install.mjs` 通过。
- `create`：生成 5 个文件，含 `测试用例与自测结果.md`。
- `status`：`files` 返回四个路径。
- 门控：P0→P1→P2 正常，G1 未确认时进入 P3 被拒（`GATE_NOT_CONFIRMED`）。
- `quick_validate` **这一轮没有跑成**：它依赖 PyYAML，本机 Python 没装。改用零依赖脚本核对了 8 个 skill/agent 文件的 frontmatter 定界、`name` 与目录名一致、`description` 非空。

### 第四轮回归（统一提问格式、知识库、测试账号）

2026-12-04：

- **真实任务反馈**：用户用第一个真实任务 `T-20261204-coin-validity`（金币支持有效期规则）完整走完七个阶段（`done`，L2，G1、G2 均已确认）。暴露出三个问题：只有需求分析阶段用 `grill-me` 的提问格式；沉淀阶段把 1 条经验写进了部署副本（用户看不到，重装会丢）；没有建立项目画像。
- **存量迁移**：仓库 `references/lessons.md` 13 条 + 部署副本新增的 1 条（el-table 固定宽度被全局样式撑满，来源 `T-20261204-coin-validity`），共 14 条，已迁到本机 `D:\project\lcc-github\worktree-manager\flowkit\knowledge\lessons\`；`INDEX.md` 条数已对上（5 / 3 / 3 / 3）。
- **脚本**：临时目录里 `init` → `create` → `status`：骨架（`knowledge/`、`profiles/`、`lessons/`、`INDEX.md`）自动建好；`create` 生成 6 个文件（含 `knowledge-draft.md`）；`status` 返回 `files`（5 个键）和 `knowledgeDir`；对已初始化的任务目录重复 `init` 返回 `alreadyInitialized` 并补上骨架。真实任务目录（老版本初始化）也补上了骨架。
- **部署**：`--deploy-flowkit-only` 9 项全部成功；8 个 skill/角色文件与源一致，副本 31 个文件无差异，副本里已没有 `lessons.md`；部署后的脚本对真实任务目录 `status` 正常返回。
- `node --check`：两个脚本通过；15 处文件引用全部存在；frontmatter 核对通过。

### 第五轮（记录子模块与需求文档页）

2026-12-04：

- **平台接口**：新增 `server/src/routes/flowkit-docs-routes.js`，注册在 `app.js`；新增 `server/test/flowkit-docs.test.js`，10 条用例全部通过（未初始化、列表排序、任务文档存在性、读文件、`../` 越界、目录外符号链接、超 2 MB、任务不存在、非法任务 ID、编辑器路径越界）。
- **前端**：新增 `FlowkitDocsPanel.jsx`、侧栏菜单项“需求文档”、`client.js` 四个接口封装、样式；`marked` 依赖已装进 `web/package.json`；`npm --prefix web run build` 通过（66 个模块）。
- **真实任务目录冒烟**：用一个临时端口的服务实例读真实目录——识别到任务 `T-20261204-coin-validity`（`done`），知识库 4 个经验类别，任务文档 4 已有、知识库候选无，经验文件 800 字符。
- **子模块**：记录仓库首提交 13 个文件（`bfdc037`）；主仓库子模块指针提交（`d5222d8`）；随后按用户要求把目录和段名统一成 `flowkit-records`（提交 `22bf452`、`bac0358`），位置指针同步改到新路径；`git submodule status` 显示 `bfdc037 flowkit-records (heads/main)`，内部仓库工作区干净。
- 改名时 `git mv flowkit` 被系统拒绝（目录被占用，根目录下其他目录可以改名），改用逐个搬子项、删空旧目录；`.git` 目录、`tasks/`、`knowledge/` 全部保留，内部仓库历史完整。
- `git ls-remote` 因无交互凭据做不了；GitHub API 查 `flowkit-records` 返回 404（私有或未建），**用户需确认它已建好并设为私有**，推送由用户执行。

### 第六轮（缺陷修复）

2026-12-06：

- **脚本**（临时目录，已清理）：`create --type bug --severity 严重` 生成缺陷模板的 `input.md`（含“缺陷快照”），`task.json` 写入 `taskType: bug`、`bugSeverity: 严重`；`set bugSeverity 一般` 生效；非法等级、给需求任务设等级、`--type requirement` 带 `--severity` 都被拒（`UNKNOWN_BUG_SEVERITY` / `SEVERITY_REQUIRES_BUG_TASK`）；`status` 返回 `taskType`/`bugSeverity`，`list` 每条带类型与等级。
- **平台**：任务列表与详情接口返回 `taskType`、`bugSeverity`；页面显示“需求”或“缺陷 · 等级”；10 条接口用例通过；`web` 构建通过。
- 尚未在真实缺陷任务里跑过：TAPD 拉取快照、复现取证、归属确认门、修复说明生成。

### 尚未验证

- `/plugin marketplace add` + `/plugin install` 的实际安装（斜杠命令需要你在 IDE 里执行）。
- 3 个 agent 是否在 IDE 里正常注册、能否被 Agent 工具调用。
- **这一轮的四项改动都还没在真实任务里跑过**：其他阶段的提问是不是统一格式；P1 有没有读知识库并汇报；P5 有没有把测试账号记进用例文档；P6 有没有逐条问沉淀。
- 知识库候选流转（`knowledge-draft.md` → P6 逐条确认 → 入库 → `INDEX.md` 条数更新）整条链路没跑过。
- `.codebuddy-plugin/marketplace.json` 的市场名与安装名是否与 IDE 实际显示一致。
- 用例质量、L0 用代码行号下结论是否够用、审查清单是否会报出太多噪音：上一个真实任务是 L2，L0 的路径还没走过。
- **“需求文档”页没在浏览器里看过**：接口和构建都过了，但平台服务要重启才会加载新路由；重启后需确认菜单出现、任务和知识库能打开、编辑器打开按钮可用。
- **记录仓库没推送过**：`flowkit-records` 是否已建好并设为私有需要用户确认；子模块指针指向的提交只在本地。

## 6. 继续修改时的注意事项

1. **状态只走脚本**。改阶段、改 Gate、改验收等级都通过 `flowkit.mjs`，不要手改 `task.json`。
2. **不改已经确认的决策**。要改先和用户确认，并更新本文件第 3 节。
3. **不再写死项目**。任何项目路径、租户、接口字段都放项目画像或任务输入，不进 `SKILL.md`。
4. **不要加 hooks 和 git 操作**（第一版约定）。
5. **agent 是新上下文**。派任务时必须给：插件目录绝对路径、任务目录绝对路径、涉及项目路径、本次范围、禁止事项。
6. **引用规则文件用绝对路径**。skill 里可用 `${CLAUDE_PLUGIN_ROOT}`，agent 里以主 agent 给出的绝对路径为准。
7. **字段以实际接口为准**。不对多种大小写/结构做兼容，除非用户要求。
8. **没有证据不写“通过”**。L0 可以用“文件路径:行号”作证据，但必须注明“代码走查”。
9. 任务目录和配置指针的默认位置不要改，改之前先问用户。
10. 新增 skill 后跑一遍 `quick_validate`（需要 PyYAML）；改脚本后跑 `node --check` 和门控回归。
11. **用例文档只放任务目录**，不往业务项目的 `.codebuddy` 下写。
12. **本版不做单元测试、e2e 脚本、TAPD 推送**；要加先和用户确认，并更新 3.12。
13. **向用户提问一律用统一格式**（`cross-cutting.md`），新增阶段或角色时也要遵守。
14. **经验和画像只写任务目录的 `knowledge/`**，不写插件目录（部署时会丢），角色 agent 只列候选、不直接入库。
15. **记录是子模块**：`flowkit/` 的 git 操作（提交、推送、切分支）全由用户手动做，flowkit 不碰；改主仓库的 `.gitmodules` 或子模块指针前先问用户。
16. **文档页的读取接口只有 GET**：唯一的 POST 是“在编辑器中打开”，新增接口时保持这个边界，路径校验不能省。
17. **缺陷归属没确认不改代码**：不要放宽这条，也不要把防御性兼容改动当成“顺手优化”；P4 审查按阻断处理（见 3.17、`references/bug-fix.md`）。
18. **bug 任务的输入模板是 `input-bug.md`**，任务目录里文件名仍是 `input.md`；换模板时改脚本的 `TASK_TEMPLATE_OVERRIDE_MAP`。

## 7. 下一步建议

1. 安装并重启（安装脚本方式已在本机执行过，见第 5 节）：
   ```
   node ai-tools/install.mjs --deploy-flowkit-only
   ```
   插件市场清单恢复后，才可以用 `/plugin marketplace add` + `/plugin install flowkit@worktree-manager-marketplace`。
2. **重启平台服务**再看“需求文档”页（新路由要重启才生效）：确认菜单出现、任务列表与知识库能打开、编辑器打开按钮可用。前端产物已经重新构建过（`web/dist`）。
3. 跑一个真实任务，重点看四件事：任何阶段的提问是不是统一格式；P1 有没有读知识库并汇报；P5 有没有把测试账号记进用例文档；P6 有没有逐条问沉淀。
4. 跑一个真实缺陷任务（`/fk-fix`），重点看：TAPD 快照是否完整、复现证据是否留了、归属有没有在进方案前问你确认、判不出来时是否停在 P1 给清单、P6 有没有生成 `修复说明-第N轮.md`。
5. 角色是否注册成功尚未验证：重启后看角色列表里有没有 `flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`。
5. 把记录仓库推上去：先确认 `flowkit-records` 已建好并设为私有，再在 `flowkit/` 里 `git push -u origin main`；之后主仓库里子模块指针才指向一个远程存在的提交。
6. 第二版再加 Bug 修复/TAPD 分支和接口定义生成分支，规则从零写。
7. 提交前检查 `git status`：新增 `ai-tools/flowkit/` 与文档页相关文件、修改了 `ai-tools/install.mjs` 和 `web/package.json`；`flowkit` 已是子模块（gitlink）；暂存区里可能还有已经不存在的旧文件（`skills/flowkit-*`、`references/lessons.md`），需要重新 add。

## 8. 关键路径速查

| 内容 | 位置 |
| --- | --- |
| 插件源码 | `D:\project\lcc-github\worktree-manager\ai-tools\flowkit\` |
| 市场清单 | 当前不存在；曾有 `<仓库根>\.codebuddy-plugin\marketplace.json`、`.claude-plugin\marketplace.json` |
| 已部署的 flowkit | `%USERPROFILE%\.codebuddy\flowkit\`（完整副本）、`.codebuddy\skills\{flowkit,fk-*}\`、`.codebuddy\agents\flowkit-*.md` |
| 需求澄清用的 skill | `%USERPROFILE%\.codebuddy\skills\grill-me\SKILL.md`（名为 `grilling`，`/grill-me` 是它的手动入口） |
| 状态脚本 | `<插件>\scripts\flowkit.mjs` |
| 配置指针 | `%USERPROFILE%\.flowkit\config.json` |
| 默认任务目录 | `D:\softwares\worktree-manager\flowkit`（平台数据目录下） |
| 用户本机实际的任务目录 | `D:\project\lcc-github\worktree-manager\flowkit-records`（主仓库的子模块；`tasks/` 放任务，`knowledge/` 是知识库） |
| 记录仓库 | `git@github.com:dreamChaser-lcc/flowkit-records.git`（私有，见 3.16；未推送） |
| 需求文档页 | 平台菜单“需求文档”，`web/src/components/FlowkitDocsPanel.jsx` |
| 文档接口 | `server/src/routes/flowkit-docs-routes.js`，`/api/flowkit/*` |
| 平台接口 | `http://127.0.0.1:5210`（只读需求任务接口） |
| 平台数据目录设置 | `GET /api/settings` 的 `dataDirectory` |
| 旧 skill | 已删除：`%USERPROFILE%\.codebuddy\skills\live-requirement-workflow` |

## 9. 与本次惠康需求的关系

flowkit 的通用经验（样式、验证、接口字段）来自本次需求的实际踩坑，原先写在 `references/lessons.md`，2026-12-04 已迁到任务目录的 `knowledge/lessons/`（见 3.14）。惠康需求本身的代码改动不属于 flowkit 的交付内容，包括：

- 提货码/批量核销页顶部与印章；
- 提货码新增 `isSubscribeLogistics` 配置与 `GET /api/OrderControllers/GrayConfig` 灰度；
- 工作台指标等。

PC 发货单配置页目前仍缺一次页面级实测（灰度接口已 curl 验证：租户 `847074673` 返回 `true`，`919751899` 返回 `false`）。
