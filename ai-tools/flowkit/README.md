# flowkit

前端需求开发工作流插件。把“拿到一个需求到做完并留下记录”的过程固定成七个阶段，中间有两处必须由用户确认。

> 从安装到跑完一个需求的完整说明见 [`USAGE.md`](./USAGE.md)（含流程图）。
> 交接、设计决策、当前进度和未验证项见 [`HANDOFF.md`](./HANDOFF.md)。
> **维护约定**：每次更新 `flowkit` 的流程、角色、命令或规则时，必须同步更新 [`USAGE.md`](./USAGE.md)、`VERSION.md` 与 `CHANGELOG.md`。

```
登记输入 → 画像确认与调研 → 完整技术方案 → 【G1 确认方案】 → 开发 → 静态审查 → 【三选一：直接收尾 / 独立测试角色生成用例与自测卡片 / 含浏览器实测】 → 经验沉淀
```

特点：

- **流程通用**：规则不绑定任何项目；项目差异写在各自的项目画像里（P1 开场必确认项目画像）。
- **完整技术方案先行**：常规需求（单项目或多项目）派 `flowkit-analyst` 深度读源码与接口，产出完整 `plan.md` 技术方案，经 G1 确认后才动代码。
- **测试与验收独立解耦**：开发与静态审查（`flowkit-reviewer`）通过后，由你决定是否派独立的 `flowkit-tester` 子 Agent 生成《测试用例与自测结果.md》、补全平台 `self-test.json` 自测卡片及按需跑浏览器验证；事后也可随时单独敲 `/fk-test` 补跑。
- **缺陷静态优先定位**：`/fk-fix` 默认先读代码与接口文档静态定性【前端】/【后端】，修完同样三选一决定是否跑 `flowkit-tester`；归属不明不改、禁止防御性兼容。
- **同一需求只有一个任务**：先 `/fk-start` 建需求任务，之后的缺陷用 `/fk-fix` 并进该任务的修复轮次。
- **提问格式统一 & 低打断**：统一 `❓ Q + ➡️ 推荐答案` 格式；开场唯一关联不干等、P1 答完不重复复述、P6 知识库候选打包一次确认。
- **关联需求但不依赖**：只读抄取 worktree-manager 平台需求快照（不自动修改平台状态），脱离平台仍可完整阅读。
- **不含提交和部署**：git 提交、合并、部署不在流程内，每次需要用户单独确认。

## 安装

需要 Node.js 18 或更高版本。

### 方式一：用安装脚本（推荐，现在可用）

在仓库根目录执行：

```
node ai-tools/install.mjs --deploy-flowkit-only
```

它做三件事：

- 把整个插件复制到 `%USERPROFILE%\.codebuddy\flowkit\`。脚本、规则、模板都在里面，仓库移动或删除不影响已装的 flowkit。
- 把 8 个 skill（`flowkit`、`fk-start`、`fk-fix`、`fk-test`、`fk-status`、`fk-next`、`fk-done`、`fk-handoff`）复制到 `%USERPROFILE%\.codebuddy\skills\`。
- 把 4 个角色（`flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`、`flowkit-tester`）复制到 `%USERPROFILE%\.codebuddy\agents\`。

skill 和角色文件里的插件目录变量会被替换成第一件事里的副本目录，所以不需要再手工告诉 AI 脚本在哪。

重启 CodeBuddy 验证：技能列表里应能看到上述 8 个 skill；角色列表里应能看到上述 4 个角色。

想连同 worktree-manager 的 skill 和 MCP 配置一起部署，去掉 `-only`：`node ai-tools/install.mjs --deploy-flowkit`。

### 方式二：作为插件安装（暂不可用）

这种方式需要仓库根目录的插件市场清单 `marketplace.json`，目前仓库里没有这个文件。恢复后在 CodeBuddy 里执行：

```
/plugin marketplace add D:\project\lcc-github\worktree-manager
/plugin install flowkit@worktree-manager-marketplace
```

团队成员把仓库克隆到本机后，把第一行里的路径换成自己的仓库路径。IDE 可能会在 skill 名字前带上插件名。

### 不要只复制 SKILL.md

只把 `ai-tools/flowkit/skills/` 下的文件夹拷进用户级 skill 目录是**不完整的**：`SKILL.md` 依赖插件目录里的 `scripts/`、`references/`、`templates/`，缺了它们，AI 能读到流程说明，但找不到脚本和规则，初始化、建任务、推进都跑不了。请用方式一，让脚本把完整副本和 skill 一起部署。

## 首次使用：初始化

第一次使用时，flowkit 会让你选择任务目录。任务目录存放每个任务的输入、方案、测试用例与自测结果、自检记录和状态，以及所有任务共用的知识库，不放进任何业务仓库。

- 如果 worktree-manager 平台正在运行，默认建议放在平台数据目录下的 `flowkit/`。
- 平台没启动时，默认建议放在用户目录下的 `.flowkit/workspace`。
- 想自己指定：`node ai-tools/flowkit/scripts/flowkit.mjs init --dir <目录>`。

位置选定后记录在 `~/.flowkit/config.json`，之后不再更改。

## 使用

| 命令 | 作用 |
| --- | --- |
| `/fk-start [<任务ID>] ["<标题>"]` | 开始一个需求任务 |
| `/fk-fix [<缺陷ID或链接>] ["<标题>"]` | 开始一个缺陷修复轮次或任务 |
| `/fk-test [<任务ID>]` | 单独启动 `flowkit-tester` 生成测试用例、更新 `self-test.json` 自测卡片或跑浏览器验收 |
| `/fk-status` | 查看进度，并在当前阶段继续 |
| `/fk-next` | 推进到下一阶段 |
| `/fk-done` | 打包确认沉淀并收尾 |
| `/fk-handoff` | 生成精简交接笔记 `handoff.md` 供新会话接力 |

也可以直接说“按工作流做这个需求”“继续上次的任务”。

完整流程见 `skills/flowkit/references/phases.md`。

### 两份记录

每个任务目录下有两份结果记录，`/fk-status` 会给出它们的完整路径：

| 文件 | 回答的问题 | 内容 |
| --- | --- | --- |
| `测试用例与自测结果.md` | 需求做对了没有 | 环境信息、访问路径、测试用例、每条用例的结果和证据、发现的问题 |
| `verification.md` | 代码本身有没有问题 | 诊断结果、代码审查问题表、未验证项 |

几点约定：

- 测试用例在方案阶段写，确认方案时一并确认；确认后编号冻结。
- 结果只有四种：通过、未通过、待验证（必须写原因）、不涉及。
- 环境信息和测试账号先从知识库里该项目的画像取，浏览器验收时再请你确认或补充。文档里不写密码、令牌、Cookie、验证码。
- 浏览器验收用到的测试账号（租户 ID、客户 ID、登录用户 ID、登录账号、身份、登录方式、来源）记在用例文档头部。
- 需求里有测试限制（例如“核销只验到弹窗，禁止点确认”）请直接说，会记进文档头部的“测试安全约定”。

### 向你提问的格式

任何阶段，只要 AI 向你提问，都是同一种格式：编号的问题加一条推荐答案，回“是”就等于接受推荐。

```
❓ **Q1** - **问题标题**：问题正文

➡️ 推荐答案
```

编号在一次对话内跨阶段连续，换新会话从 Q1 重新开始。需求分析阶段用 `grilling` 来问，其他阶段由 AI 照同样的格式问。

### 知识库

任务目录下的 `knowledge/` 是所有任务共用的知识库，每个任务都往里沉淀、也从里参考：

```
<任务目录>/
├── tasks/                      每个任务的记录
└── knowledge/
    ├── INDEX.md                目录
    ├── profiles/<项目名>.md     项目画像 + 该项目的验收环境和测试账号
    └── lessons/<类别>.md       通用经验：布局与样式、组件与定位、接口与灰度、验证
```

- **读**：需求分析开始时按三层读（目录 → 涉及项目的画像 → 相关类别的经验），并告诉你这次参考了哪些。
- **写**：任务进行中发现的值得沉淀的内容先记在任务的 `knowledge-draft.md`，到沉淀阶段**逐条问你**，你点头的才入库。
- 插件目录只放规则和模板，不往里写经验或画像。
- 知识库里不写密码、令牌、Cookie、验证码。

## 目录结构

```
ai-tools/flowkit/
├── plugin.json                 插件清单
├── skills/
│   ├── flowkit/                流程入口：判断从哪里开始、按阶段执行
│   ├── fk-start/  fk-fix/  fk-status/  fk-next/  fk-done/  五个命令（fk 是 flowkit 的缩写）
├── agents/                     flowkit-analyst、flowkit-implementer、flowkit-reviewer
├── references/                 流程规则、任务目录、验收分级与用例、代码审查、缺陷修复、知识库、Figma、平台关联
├── templates/                  任务的输入、方案、测试用例与自测结果、自检记录、知识库候选模板
├── profiles/_template.md       项目画像模板（实际画像放在任务目录的知识库里）
└── scripts/flowkit.mjs         状态脚本：初始化、建任务、关联需求、门控、推进、知识库骨架
```

## 团队维护

- 流程规则、模板和画像模板随本仓库走，通过合并请求修改。
- 项目画像、验收环境和经验在各自机器的任务目录下的 `knowledge/` 里；个人的任务记录也在那里，互不影响。
- 任务记录和知识库里不要写入账号密码、令牌等敏感信息。

## 设计取舍

- 第一版只有主流程。Bug 修复、接口定义生成分支计划在后续版本加入。
- 第一版不做单元测试和 e2e 脚本：业务项目多数没有测试框架，纳入等于往业务仓库引入框架和依赖。验证靠测试用例文档加浏览器实测。
- 第一版不使用 hooks 强制拦截，阶段门控靠状态脚本和流程约定。
