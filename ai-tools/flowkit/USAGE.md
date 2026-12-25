# flowkit 使用指南（v0.5.10）

> [!IMPORTANT]
> **文档同步维护约定**：每次修改或升级 `flowkit` 的阶段流程、命令、角色分工、门控或参考规则时，**必须同步更新本 `USAGE.md`**（以及 `README.md`、`VERSION.md`、`CHANGELOG.md`），并重新执行部署脚本同步全局副本。

从没装过开始，到跑完一个需求或修完一个缺陷，每一步要做什么。想看简短概览见 [`README.md`](./README.md)，版本演进见 [`VERSION.md`](./VERSION.md)。

## 它解决什么问题

你给一个前端需求（TAPD 需求、Figma 链接、接口文档或文字描述），`flowkit` 用四个隔离上下文的专业角色（`analyst` / `implementer` / `reviewer` / `tester`）把它推进完成：
1. **先确认项目画像、问清需求模糊点**，再深度读源码产出**完整技术方案（`plan.md`）**；
2. **G1 技术方案经你确认后**才开始写代码，写完必做独立**静态代码审查（`verification.md`）**；
3. **测试与验收独立解耦**：静态审查通过后，由你**三选一**决定——① 直接收尾，② 派独立 `flowkit-tester` 仅生成测试用例与平台「自测信息」卡片（`self-test.json`，不开浏览器），或 ③ 派 `flowkit-tester` 生成用例与自测卡片并开浏览器实测验证。

## 需求开发全程一览

```mermaid
flowchart TD
    A["安装 flowkit"] --> B["初始化任务目录<br/>每台机器只需一次"]
    B --> C["/fk-start 开始需求任务"]
    C --> D["P0 登记输入<br/>唯一匹配平台需求直接汇报推进"]
    D --> E["P1 确认项目画像 + 需求澄清<br/>派 flowkit-analyst 深度调研源码/接口/Figma"]
    E --> F["P2 产出完整技术方案 plan.md<br/>（不捆绑写测试用例）"]
    F --> G{"G1：你确认技术方案？"}
    G -->|有调整意见| F
    G -->|确认| H["P3 开发<br/>派 flowkit-implementer 按方案实现"]
    H --> I["P4 静态代码审查<br/>派 flowkit-reviewer 只读盲审，阻断项清零"]
    I --> J{"测试三选一：下一步怎么走？"}
    J -->|"① 跳过测试直接收尾"| L["P6 经验沉淀<br/>候选清单打包一次确认入库"]
    J -->|"② 仅生成用例 + 自测卡片（不开浏览器）"| K1["P5 派独立 flowkit-tester (docs-only)<br/>生成 测试用例与自测结果.md + self-test.json"]
    J -->|"③ 生成用例 + 自测卡片 + 浏览器实测"| K2["P5 派独立 flowkit-tester (with-browser)<br/>Playwright / ego 实测留图 + 更新 self-test.json"]
    K1 --> G2{"G2：你接受验收结果？"}
    K2 --> G2
    G2 -->|需改代码返工| H
    G2 -->|接受| L
    L --> M["done 任务完成<br/>（事后仍可随时敲 /fk-test 补生成自测与用例）"]
```

---

## 第 1 步：安装与升级

前提：Node.js ≥ 18。在仓库根目录执行：

```bash
node ai-tools/install.mjs --deploy-flowkit-only
```

脚本会自动完成三件事并校验版本号一致性：
- 将完整插件副本（脚本、规则、模板、文档）复制到 `%USERPROFILE%\.codebuddy\flowkit\`（与本仓库路径解耦）；
- 将 **8 个 Skill**（`flowkit`、`fk-start`、`fk-fix`、`fk-test`、`fk-status`、`fk-next`、`fk-done`、`fk-handoff`）部署到 `%USERPROFILE%\.codebuddy\skills\`；
- 将 **4 个角色**（`flowkit-analyst`、`flowkit-implementer`、`flowkit-reviewer`、`flowkit-tester`）部署到 `%USERPROFILE%\.codebuddy\agents\`，并自动把 `${CLAUDE_PLUGIN_ROOT}` 替换为实际副本路径。

> **注意**：不要只手动复制 `SKILL.md`，因为 Skill 依赖副本目录中的 `scripts/flowkit.mjs`、`references/` 与 `templates/`。升级时重跑同一条命令即可整体覆盖。
>
> **子角色模型可选本机绑定**：4 个角色默认不绑定固定模型（自动跟随你当前终端主会话的模型，跨 CLI 最稳）。若希望为不同角色指定不同模型（如强推理模型做调研/盲审、轻量模型生成测试文档），可在平台「Agent 工作台 → 配置 CLI（设置页）」底部的 **「flowkit 子角色模型覆盖」** 填写保存——仅写入本机 `~/.flowkit/config.json` 与 `%USERPROFILE%\.codebuddy\agents\flowkit-*.md`，不污染仓库源码，重跑 `install.mjs` 升级时也会自动保留。

---

## 依赖工具、MCP 与换机迁移清单

`flowkit` 的核心状态机脚本（`flowkit.mjs`）零第三方依赖，但完整跑通「需求澄清 → 读 Figma / TAPD → 浏览器实测 → 多 Agent 调度」依赖以下生态工具。**换新电脑时照下表逐项安装即可 100% 还原环境：**

### 1. 基础必须依赖

| 工具 | 级别 | 用途 | 获取地址 / 安装方式 |
| --- | --- | --- | --- |
| **Node.js ≥ 18** | 必须 | 运行 `flowkit.mjs`、安装脚本与 `worktree-manager` 平台 | https://nodejs.org/ |
| **Git** | 必须 | 仓库与 worktree 管理、`git diff` 审查 | https://git-scm.com/ |
| **Agent CLI**（如 CodeBuddy CLI / Claude Code） | 必须 | 加载 Skill 与调度四个子角色 | 按对应官方 CLI 文档安装 |

### 2. 推荐配套桌面/终端工具

| 工具 | 级别 | 对应能力 | 获取地址 / 说明 |
| --- | --- | --- | --- |
| **worktree-manager** | 推荐 | 需求任务管理、多项目 worktree 创建、「Agent 工作台」与「需求文档 / 自测信息」可视化 | https://github.com/dreamChaser-lcc/worktree-manager |
| **Herdr**（含 `hc` CLI） | 推荐 | 平台「Agent 工作台」多终端调度与一键接力 | 官网：https://herdr.dev ｜ GitHub：https://github.com/herdrdev/herdr |
| **Ego Lite**（`ego-browser`） | 浏览器实测推荐 | 带持久化登录态与多 Profile 的协作浏览器（后台同根域免重复登录、H5 CDP 移动端模拟与 Cookie 注入） | 官网：https://lite.ego.app/ （Windows 下载安装并完成首次引导，自动注册 `ego-browser` 到 PATH；终端执行 `ego-browser skill` 验证就绪） |

### 3. 按需配置的 MCP Server（`~/.codebuddy/mcp.json`）

> 以下配置均已脱敏，换机时将 `<...>` 替换为你自己的个人 Token / API Key 即可；不需要某项能力时可省略或设 `"disabled": true` 以节省上下文 Token。

| MCP 名称 | 用途 | 依赖前置 | 官方仓库 / 包地址 |
| --- | --- | --- | --- |
| **Playwright MCP** | 无痕/免登隔离浏览器实测（`ego-browser` 之外的备选） | Node.js (`npx`) | https://github.com/executeautomation/mcp-playwright （或微软官方：https://github.com/microsoft/playwright-mcp ） |
| **Framelink Figma MCP** | P1 调研直接读取 Figma 节点尺寸/样式与导出素材 | Node.js + Figma Personal Access Token | https://github.com/GLips/Figma-Context-MCP （npm：`figma-developer-mcp`） |
| **TAPD MCP** | 读取/回写 TAPD 需求与缺陷（受规则约束，默认不擅自调用） | Python **`uv` / `uvx`**（https://docs.astral.sh/uv/ ） | https://pypi.org/project/mcp-server-tapd/ （PyPI：`mcp-server-tapd`） |
| **GitLab MCP**（可选） | 查仓库、看 Diff 或经确认后操作 MR | Node.js (`npx`) + GitLab PAT | npm：`gitlab-mcp` |

脱敏 `mcp.json` 参考片段：

```json
{
  "mcpServers": {
    "Playwright MCP Server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@executeautomation/playwright-mcp-server"]
    },
    "Framelink Figma MCP Server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "figma-developer-mcp", "--figma-api-key=<YOUR_FIGMA_API_KEY>", "--stdio"]
    },
    "TAPD MCP Server": {
      "type": "stdio",
      "command": "uvx",
      "args": ["mcp-server-tapd"],
      "env": {
        "TAPD_ACCESS_TOKEN": "<YOUR_TAPD_ACCESS_TOKEN>",
        "TAPD_API_BASE_URL": "https://api.tapd.cn",
        "TAPD_BASE_URL": "https://www.tapd.cn"
      }
    },
    "GitLab": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "gitlab-mcp@latest"],
      "env": {
        "GITLAB_API_URL": "https://<YOUR_GITLAB_HOST>/api/v4",
        "GITLAB_PERSONAL_ACCESS_TOKEN": "<YOUR_GITLAB_TOKEN>"
      }
    }
  }
}
```

### 4. 配套 Skill 与私有配置换机 Checklist

换新电脑时，除上述工具外按顺序核对以下 5 项：
1. **一键部署本仓库 Skill 与 flowkit**：在 `worktree-manager` 根目录执行 `node ai-tools/install.mjs --global --deploy-flowkit`（同时装好 `worktree-manager` Skill + `flowkit` 8 个 Skill + 4 个角色）；
2. **可选配套外部 Skill**：
   - `ego-browser` Skill（配合 Ego Lite 使用，随 Ego 生态安装）；
   - `grilling` Skill（P1 逐轮追问澄清；若新电脑未装，主 Agent 会自动按相同的 `❓ Q + ➡️` 格式兜底，不影响运行）；
3. **拉取私有记录与知识库仓库**：克隆你的私有任务/知识库仓库（如 `flowkit-records/`，含 `knowledge/verify-env.md`、`knowledge/profiles/*.md` 与 `knowledge/lessons/*.md`），并用 `flowkit.mjs init --dir <路径>` 指向它；
4. **还原系统 hosts 映射**：如本地开发需要同顶级域名共享 Cookie/Token（参见私有 `knowledge/verify-env.md`），记得在新电脑 `C:\Windows\System32\drivers\etc\hosts` 补齐本地开发域名映射；
5. **（可选）设置四角色本机模型**：在平台「设置页 → flowkit 子角色模型覆盖」按需绑定各子角色模型（保存在新电脑 `~/.flowkit/config.json`）。

---

## 第 2 步：初始化任务目录（每台机器只需一次）

任务目录存放所有任务的方案、自检、自测卡片、缺陷轮次记录与共享知识库，**不放进任何业务代码仓库**。

首次运行 `/fk-start` 时会先给出建议路径，经你确认后初始化并记录在 `~/.flowkit/config.json`：
- 若 `worktree-manager` 平台正在运行：默认建议放在平台数据目录下的 `flowkit/`（平台「需求文档」与「Agent 工作台」可直接读取展示）；
- 若平台未启动：默认建议放在 `~/.flowkit/workspace`；
- 手动指定：`node %USERPROFILE%\.codebuddy\flowkit\scripts\flowkit.mjs init --dir <目录>`。

---

## 第 3 步：开始任务与关联平台需求

- **新需求开发**：输入 `/fk-start [<任务ID>] ["<标题>"]`（或直接说“按 flowkit 工作流做这个需求”）。
- **缺陷修复**：输入 `/fk-fix [<缺陷ID或链接>] ["<标题>"]`。
- **单独生成测试用例 / 自测卡片 / 浏览器验收**：输入 `/fk-test [<任务ID>]`。

如果需求已在 `worktree-manager` 平台创建过，建任务时会自动只读抄取一份快照（需求名、`requirementUrl` 需求链接、分支名、各项目主仓库与 worktree 路径）：
- **精确匹配到唯一需求时**：AI 一句话汇报关联信息后直接进入 P1，不再停下干等确认；
- **松耦合原则**：`flowkit` 只读平台快照，**不会自动修改平台的需求状态（待开发/开发中/测试中）**，平台状态由你自己掌控。

---

## 四个角色与阶段协同

为了防止单个会话翻阅大量源码和测试输出导致上下文爆窗，常规需求（无论单项目还是多项目）默认由主 Agent 调度四个独立子 Agent 协同完成：

```mermaid
sequenceDiagram
    actor U as 你
    participant M as 主 Agent
    participant A as flowkit-analyst (调研与写方案)
    participant I as flowkit-implementer (写代码)
    participant R as flowkit-reviewer (只读审查)
    participant T as flowkit-tester (独立测试验收)

    U->>M: /fk-start 给出需求
    M->>M: P0 建任务 + 关联快照 + 轻写 input.md（不看大图/不翻源码）
    M->>U: P1 展示/起草项目画像请确认 + 首轮需求澄清
    U->>M: 确认画像 & 回答澄清问题
    M->>A: 派发深度看图/源码/接口/Figma 调研
    A-->>M: 直接落盘 plan.md（及按需 apidoc.md），仅返回精简摘要 + Agent ID
    M->>U: P2 基于摘要发起 G1 技术方案确认
    opt G1 多轮追问或修改方案
        U->>M: 追问源码细节或调整方案（支持平台定向对话）
        M->>A: Agent({ resume }) 唤醒原班 analyst 零重读续聊并局部 Edit plan.md
        A-->>M: 返回精简答复与修改点
        M->>U: 简明转述结论
    end
    U->>M: 确认方案（G1）
    M->>I: P3 按已确认的 plan.md 实现代码
    I-->>M: 代码完成 + 诊断无错
    M->>U: 停在 P3 汇报改动文件与诊断结果（不自动跑 reviewer）
    opt 继续提多轮代码调整/重构
        U->>M: 提出微调/重构意见
        M->>I: Agent({ resume }) 复用原 implementer 修改
        I-->>M: 修改完成 + 诊断无错
        M->>U: 再次停在 P3 汇报（仍不自动跑 reviewer）
    end
    U->>M: 确认代码满意，开始统一静态审查（或选跳过审查）
    M->>R: P4 一次性统一静态 Code Review
    R-->>M: 审查报告（若查出阻断项交原 implementer 修复并自动增量复审闭环，写 verification.md）
    M->>U: 汇报改动与静态审查结果，提供「测试三选一」
    alt 选 ① 直接收尾
        U->>M: ① 跳过测试生成
    else 选 ② 或 ③ 启动独立测试角色
        U->>M: ② 仅生成用例与自测卡片 / ③ 含浏览器实测
        M->>T: P5 独立上下文运行 flowkit-tester
        T-->>M: 产出 测试用例与自测结果.md + self-test.json（及实测截图）
        M->>U: G2 汇报测试与待验证项请确认
        U->>M: 确认接受（G2）
    end
    M->>U: P6 知识库候选清单打包一次确认入库 → done
```

| 阶段 | 你做什么 | AI（主 Agent + 四角色）做什么 | 产出文件 |
| --- | --- | --- | --- |
| **P0 登记输入** | 给需求说明、Figma/接口文档、测试限制 | 建任务抄快照（唯一匹配直接推进），原样记录输入与安全约定 | `input.md` |
| **P1 画像确认与调研** | **确认项目画像**（沿用已有画像或确认新起草画像）+ 回答需求澄清 | 开场读 `knowledge/` 确认项目画像；澄清模糊点（答完不重复复述）；派 `flowkit-analyst` 深度查代码；若涉及接口变更同步按需生成精简增量版 `apidoc.md` | `input.md` 澄清结论、`knowledge/profiles/`、`apidoc.md`（按需） |
| **P2 技术方案** | 审阅完整技术方案，确认（G1）或提修改意见 | 产出扎实完整的**技术方案 `plan.md`**（目标范围、调研结论、文件级改动设计、影响面与风险） | `plan.md` |
| **P3 代码开发** | 审阅代码/本地看效果，可连续提多轮调整，满意后确认进 P4 统一审查（或选跳过审查） | 派 `flowkit-implementer` 按方案实现并跑诊断；**每次开发/调整完先停在 P3 汇报，不自动跑 reviewer** | 业务代码改动 |
| **P4 统一静态审查与分叉** | 确认进入审查；通过后在**测试三选一**中拍板下一步（①直接收尾 / ②仅生成文档与自测卡 / ③含浏览器实测） | 派 `flowkit-reviewer` 一次性统一盲审，阻断项交原 `implementer` 修复并自动增量复审闭环后写入 `verification.md` | `verification.md` |
| **P5 测试与验收（按需）** | 选 ②/③ 时查看用例与结果，确认（G2）或要求返工 | 派独立 `flowkit-tester` 生成用例、补全 `self-test.json` 自测卡片，按需开 Playwright / ego 实测留图 | `测试用例与自测结果.md`、`self-test.json`、`assets/` |
| **P6 经验沉淀** | 对打包合并的一张候选清单**一次确认**（如“全部入库”或“仅 1、3 入库”） | 将你确认的条目写入共享 `knowledge/` 并更新 `INDEX.md`，任务置为 `done` | `knowledge/` |

### 关键交互细节

- **统一提问格式**：所有提问均采用 `❓ QN - 标题` + `➡️ 推荐答案`（回复“是/确认”即采纳推荐项），单次会话编号连续。
- **浏览器硬边界**：`ego` 与 `Playwright MCP` 仅在 P1 看在线原型/文档时开放；**P1 之后所有阶段及 `/fk-fix` 全程默认禁止擅自开浏览器**，只有你在三选一中明确选了 ③（或同意现场抓包）才会启动。
- **主会话瘦身与同会话单角色单实例强制复用**：主 Agent 仅做轻量编排（严禁在 P0/P1 批量看大量需求图片或深度翻源码）；`flowkit-analyst` 调研完毕后直接落盘 `<任务目录>/plan.md`（及按需 `apidoc.md`）并只回精简摘要 + `[Agent ID]`。同一次主会话内，四角色（`analyst` / `implementer` / `reviewer` / `tester`）默认**每个角色只新建 1 个实例**，后续 G1 讨论、开发调整重构、P4 返工、多轮复审或复测一律强制传 `Agent({ resume })` 复用原班实例（配合平台自动附带的角色映射提示，老会话也能直接衔接上下文、命中缓存）。
- **敏感凭据保护**：测试账号的密码、Token、Cookie **绝不静默写文件**；仅在你明确同意后才写入 `self-test.json`（平台默认掩码展示、支持一键复制）或项目画像。

---

## 任务目录留存的文件

```
<任务目录>/
├── workspace.json                最近操作的任务指针
├── knowledge/                    所有任务共用的知识库
│   ├── INDEX.md
│   ├── verify-env.md             可选：私有集群域名映射、本地 hosts 与登录态注入规则（不入公开仓）
│   ├── profiles/<项目名>.md       项目画像（规范/目录/启动方式 + 验收环境与测试账号）
│   └── lessons/<类别>.md         跨项目通用经验与避坑指南
└── tasks/<任务ID>/
    ├── task.json                 任务状态机、轮次、Gate、平台需求只读快照（仅脚本修改）
    ├── self-test.json            平台「自测信息」交互卡片数据源（访问入口、账号、安全约定、分轮自测要点）
    ├── input.md                  原始需求、需求澄清结论、测试安全约定
    ├── plan.md                   完整技术方案（P2 产出，G1 确认）
    ├── apidoc.md                 按需生成：精简增量接口契约（仅涉及接口变更时由 P1 产出，顶部保留在线原文链接，平台显示「接口文档」Tab）
    ├── verification.md           静态代码审查与自检表（P4 产出）
    ├── 测试用例与自测结果.md       按需生成：仅在运行 flowkit-tester / /fk-test 时创建
    ├── handoff.md                按需生成：运行 /fk-handoff 时的跨会话接力临场笔记
    ├── assets/                   按需生成：实测截图与附件目录（Markdown 用相对路径 assets/xxx.png 引用）
    ├── knowledge-draft.md        任务进行中收集的知识库候选（收尾打包一次确认）
    └── 修复-第N轮.md              每次 /fk-fix 缺陷修复轮次的独立闭环记录
```

---

## `/fk-test` 与浏览器验证怎么走（v0.5.2）

不论是在需求开发 P4 静态审查通过后、`/fk-fix` 静态验证通过后选了 ② / ③，还是事后单独输入 `/fk-test`，都由独立测试角色 **`flowkit-tester`** 在干净上下文中完成，且浏览器模式前置了完整的 **Pre-flight 就绪检查**，避免子 Agent 跑一半因端口没起或测错分支反复折返：

```mermaid
flowchart TD
    Start(["选 ② / ③ 或手动输入 /fk-test"]) --> Mode{"选择执行模式"}
    Mode -->|"模式 A：docs-only（不开浏览器）"| TesterDocs["派独立 flowkit-tester<br/>全量用例 + 代码走查 + 更新 self-test.json"]
    Mode -->|"模式 B：with-browser（含浏览器实测）"| Preflight["主 Agent 前置 Pre-flight 检查<br/>读 knowledge/verify-env.md + profiles/项目画像<br/>自动推导目标 URL、集群与登录策略"]
    Preflight --> PortCheck{"访问本地地址？<br/>探测端口与监听进程目录"}
    PortCheck -->|"远端测试环境 / 已起且属当前 worktree"| PackConfirm["一次打包确认（5 项测试信息）：<br/>① 推荐工具（需登录优先 ego-browser / 免登 Playwright）<br/>② 目标 URL（含 prod→pre 映射）与本地服务状态<br/>③ 登录策略（后台同根域复用 / H5 Cookie 键名与 UserID）<br/>④ 是否生成验证截图（默认：否，省 Token；遇报错/接口异常可选择性留证）<br/>⑤ 安全约定与凭据授权"]
    PortCheck -->|"端口未启动"| StartOpt["二选一：你自行启动 / 授权 AI 临时后台启动（测完自动关）"] --> PackConfirm
    PortCheck -->|"端口被主仓库或旧 worktree 占用"| WarnBlock["强制告警拦截（列出 PID 与目录，防止测错代码）"] --> PackConfirm
    PackConfirm -->|"你确认继续"| TesterBrowser["派独立 flowkit-tester 启动浏览器<br/>（ego-browser 先跑 ego-browser skill）"]
    TesterBrowser --> LoginBranch{"项目登录策略"}
    LoginBranch -->|"H5：根域 Cookie 注入"| CookieInject["打开同根域 hosts/远端页面<br/>先通过 CDP 开启移动端模式（390x844/mobile/touch/UA）<br/>按 verify-env.md 写入根域 UserID Cookie 并刷新"] --> RunCases
    LoginBranch -->|"后台：同根域登录态复用"| LoginProbe{"一次探测登录态与租户"}
    LoginProbe -->|"未登录 / 过期 / 租户不对"| LoginHold["打开同根域线上跳板登录页并挂起（严禁 AI 滑滑块/乱填密码）<br/>三选一：① 你手动滑块登录后回「继续」（切回本地刷新）<br/>② 换已有 ego Profile  ③ 降级 docs-only"]
    LoginHold -->|"登录完成继续"| RunCases
    LoginProbe -->|"已登录（Profile 持久化复用）"| RunCases["逐条实测可测项（省 Token 三件套取证：<br/>① DOM 快照/关键数值验证 ② 真实接口参数与响应 ③ 控制台零新增报错；<br/>默认不截图，仅用户开启或遇报错/接口异常需定责留证时才截关键图存 .wtm-screenshots/）<br/>难造数异常走代码走查；遇 ❌ 未通过不中断剩余独立用例"]
    RunCases --> UpdateCard["补全 测试用例与自测结果.md + self-test.json<br/>（若 AI 临时起过 dev server 则自动关闭）"]
    TesterDocs --> Summary(["一次性汇总通过 / 未通过 / 待验证清单<br/>有 ❌ 未通过时由你拍板：打回 implementer 修复复测 或 记录遗留"])
    UpdateCard --> Summary
```

### 环境 URL 推导与新项目/新路由增量回写知识库闭环

```mermaid
flowchart LR
    subgraph Input["两种触发来源"]
        I1["TAPD 缺陷模式<br/>提取 URL / 集群标识 / zbid / H5 UserID<br/>命中 prod 自动映射改写为 pre"]
        I2["日常本地自测模式<br/>读项目类型（后台/H5）+ worktree 实际端口<br/>+ git diff 改动路由 → 拼同根域 hosts 地址"]
    end

    subgraph KB["私有知识库（不进公开仓库）"]
        K1["knowledge/verify-env.md<br/>集群域名映射 · 本地 hosts · Cookie 键名 · 默认自测 ID"]
        K2["knowledge/profiles/项目名.md<br/>项目类型 · 本地端口 · 常用验证路由表 · ego Profile"]
    end

    K1 --> Engine["Pre-flight 自动推导与登录引擎"]
    K2 --> Engine
    I1 --> Engine
    I2 --> Engine

    Engine --> Run["flowkit-tester 执行验证并对比已有知识库"]
    Run --> Diff{"发现未登记的新项目端口、<br/>新验证路由或新集群域名？"}
    Diff -->|"否"| End(["直接收尾"])
    Diff -->|"是"| Draft["自动写入本任务 knowledge-draft.md 候选"]
    Draft --> Confirm{"P6 / 收尾打包一次确认"}
    Confirm -->|"你回「是」"| WriteBack["自动回写对应知识库文件：<br/>新项目类型/端口/新路由 → profiles/项目名.md<br/>新集群/新域名/Cookie 规则 → verify-env.md"]
    WriteBack -.->|"下次验证直接复用"| K1
    WriteBack -.->|"下次验证直接复用"| K2
```

- **私有环境规则自动驱动（`knowledge/verify-env.md`）**：
  - 将团队私有的集群域名映射、本地 hosts 规律、Prod→Pre 映射规则、后台登录跳板页、H5 根域 Cookie 键名与默认自测参数写入私有 `<knowledgeDir>/verify-env.md`（不进公开插件仓库，格式见 `templates/verify-env.md`）；
  - **TAPD 缺陷模式**：自动从 TAPD 提取 URL、集群标识、租户 ID 与 H5 `UserID`（命中 `prod` 自动改写到 `pre`）；
  - **本地开发自测模式**：按项目类型（后台/H5）+ 运行端口 + `git diff` 改动路由，自动拼接同根域本地 hosts 地址；后台优先依托 `ego-browser` 持久化 Profile 与同顶级域名共享免登（过期时跳板页人工滑块接力），H5 按四级优先级取值并自动向根域写入 Cookie 后刷新（零手动干预）；
  - **新项目与新路由自动增量沉淀**：`flowkit-tester` 测完会自动对比已有画像，把尚未登记的新项目类型/本地端口、新验证过的页面路由（写入 `profiles/<项目名>.md`）及新发现的集群域名（写入 `verify-env.md`）列入 `knowledge-draft.md` 候选，收尾打包一次确认后自动同步入库，越用越全。
- **浏览器工具自动推荐**：需登录态的管理后台/业务站**默认优先推荐 `ego-browser`**（直接复用本机已有登录态与多 Profile）；纯免登 URL 或需无痕隔离时推荐 **`Playwright MCP`**，启动前在 Pre-flight 清单里亮出推荐项供确认或改选。
- **H5 强制移动端模拟（等价 `Ctrl+Shift+M`）**：用 `ego-browser` 测 H5 项目时，强制通过 `page.cdp()` 开启移动端设备视口（`390×844`、`mobile: true`）、触摸模拟与 iPhone UA 后刷新再测，严禁用 PC 宽屏测 H5。
- **默认不生成验证截图（极致省 Token）+ 异常选择性留证**：
  - 浏览器实测默认用纯文本的「DOM 快照/关键数值 + 真实接口参数与响应 + 控制台零新增报错」作证据，正常通过用例**默认不截图**，省去大量多模态视觉 Token；
  - Pre-flight 打包确认清单会显式列出「是否生成验证截图（默认：否）」，需要视觉留图时可一键开启；即使默认不开，遇到明确 **❌ 未通过、报错或接口返回参数异常需定责留证** 时，仍可选择性截 1~2 张关键现场图；
  - 凡留存截图均统一保存到 `<需求工作区根目录>/.wtm-screenshots/`（与各项目 worktree 同级、不污染业务 git；严禁再存到 `C:/Users/.../ego-shots/`），文档里用 `![说明](路径)` 嵌入；平台 `/api/flowkit/asset` 已按白名单安全支持直接渲染工作区截图及兼容历史截图。
- **修复轮次顶部总览一屏速览**：`修复-第N轮.md` 顶部必写「一、本轮修复总览」表（编号 / 缺陷摘要 / 归属 / 修复状态 / 验证状态 / 结论与存在的问题）与「未解决/遗留问题」，正文精简保留来源现象、归属与根因、改动文件表和验证结论，禁止照抄大段 TAPD 原始 HTML 或多节重复写废话。
- **防测错分支（Pre-flight 端口归属检查）**：访问 `localhost` / 本地 dev 域名时，主 Agent 会先查端口占用进程的目录是否属于当前 worktree，若被主仓库或其他旧 worktree 占着会直接告警拦截。
- **用例全量写、实测按可行性分流**：《测试用例与自测结果.md》全量覆盖正向、边界、异常与反向操作；真实环境能点通的全部浏览器实测并核对三件套（截图 + 接口 + 控制台零错），极难造数的异常分支（如接口 500/特殊灰度）走代码走查附行号或标 `⏳ 待验证`，绝不改业务代码强行造数。

---

## 缺陷修复怎么走（`/fk-fix`）

缺陷修复不走七阶段，不改动需求任务的阶段与 G1/G2，一轮只维护一个 `修复-第N轮.md`，**默认静态优先定位、不开浏览器复现，修完同样对齐「测试三选一」**：

```mermaid
flowchart TD
    A["/fk-fix 给出缺陷<br/>描述 / 截图 / 报错 / 链接"] --> B["find 查同需求已有任务"]
    B -->|已有需求任务| C["fix 开启第 N 轮修复（locating）<br/>需求任务阶段与 Gate 不变"]
    B -->|无任务| D["询问先 /fk-start 建需求<br/>或 --standalone 建独立缺陷任务"]
    C --> E["静态优先定位<br/>先读已有 input/plan/接口/画像 + 查业务代码"]
    D --> E
    E --> F{"代码/接口能否直接定性前后端归属？"}
    F -->|能自证| H["写入文件:行号或接口证据<br/>跳过浏览器复现"]
    F -->|静态看不出| G["先征得你同意才开浏览器/抓包<br/>仍判不出则列排查清单请示你"]
    G --> H
    H --> I{"归属前端还是后端？"}
    I -->|后端问题| J["禁写前端防御性兼容<br/>只写证据与建议修法，等你确认本次不改代码"]
    I -->|前端问题| K{"命中复杂缺陷阈值？<br/>(≥3文件/跨端/共用组件/多改法)"}
    K -->|是| L["先列修复方案经你确认"]
    K -->|否| M["fixing → verifying<br/>最小改动修复 + lint 与静态走查自检"]
    L --> M
    M --> N{"awaiting-confirm：汇总根因与改动 + 测试三选一"}
    N -->|"① 直接接受关轮次"| P["fix-close --confirm 收口"]
    N -->|"② 派 flowkit-tester 更新自测要点与 self-test.json（不开浏览器）"| O["独立上下文运行 flowkit-tester (bug 模式)"]
    N -->|"③ 派 flowkit-tester 更新自测并开浏览器实测"| O
    O --> P
    J --> P
    P --> Q["知识库候选打包一次确认 + 按需确认后回写 TAPD"]
```

---

## 八个命令速查

| 你想做什么 | 命令 | 说明 |
| --- | --- | --- |
| 开始需求开发 | `/fk-start [<任务ID>] ["<标题>"]` | 建任务、确认项目画像、澄清需求、出完整技术方案并推进开发 |
| 修复缺陷 | `/fk-fix [<缺陷ID或链接>] ["<标题>"]` | 同需求追加修复轮次，静态优先定位，修完三选一是否跑测试角色 |
| **单独跑测试与自测卡片** | `/fk-test [<任务ID>]` | 随时单独派 `flowkit-tester` 生成/更新《测试用例与自测结果.md》与 `self-test.json`（可选是否开浏览器） |
| 查看进度并继续 | `/fk-status [<任务ID>]` | 查看当前阶段、轮次、已有文档路径并从断点恢复 |
| 推进下一阶段 | `/fk-next [<任务ID>]` | 处理 G1 / 测试三选一 / G2 门控并推进阶段 |
| 沉淀并收尾 | `/fk-done [<任务ID>]` | 打包一次确认知识库候选入库，将任务置为 `done` |
| **跨会话/防爆窗接力** | `/fk-handoff [<任务ID>]` | 将临场进度浓缩写入 `handoff.md`（≤40 行），配合平台「♻️ 换新会话接力」无缝切换新窗口或其他 CLI |
| 统一入口路由 | `/flowkit` | 自动判断当前状态并路由到上述子命令 |

---

## 跨会话接力与记录提交

### 换新会话或上下文快满时怎么接力
1. **常规断点恢复**：新开终端输入 `/fk-status`，AI 会按 `task.json` 与已有文档从当前阶段继续（提问编号从 `Q1` 重排）。
2. **上下文快满主动接力**：在旧终端输入 `/fk-handoff` 生成精简 `handoff.md`，然后在平台「Agent 工作台」点击 **「♻️ 换新会话接力」**（或运行 `flowkit.mjs handoff --cwd <worktree路径>`），新会话无需吞入几千行历史对话即可精准接手。

### 任务记录仓库怎么提交
如果任务目录挂载在你的私有记录 git 子模块中，`flowkit` 不会自动执行任何 git 操作，需要归档时手动两步提交：

```bash
cd <任务目录>
git add -A
git commit -m "记录：<任务编号>"
git push

# 若挂载为主仓库子模块，再回主仓库更新指针（切勿把私有记录推到公开仓库）
```

---

## 常见问题排查

| 现象 | 原因 | 解决办法 |
| --- | --- | --- |
| 提示 `NOT_INITIALIZED` | 当前机器尚未初始化任务目录 | 运行 `/fk-start` 按提示确认目录，或手动执行 `flowkit.mjs init --dir <目录>` |
| 提示 `GATE_NOT_CONFIRMED` | G1（技术方案）或 G2（验收/跳过确认）尚未确认 | 审阅 AI 列出的要点后明确回复确认 |
| 平台「需求文档」里没看到《测试用例与自测结果.md》 | v0.5.0 起不再预置空白用例模板，且开发完选了 ① 跳过测试 | 正常现象；想补生成时随时运行 `/fk-test` 选 `docs-only` 即可生成用例与 `self-test.json` 自测卡片 |
| 新命令 `/fk-test` 或角色 `flowkit-tester` 找不到 | 尚未重跑部署脚本或未重启 CLI / IDE | 在仓库根目录执行 `node ai-tools/install.mjs --deploy-flowkit-only` 后重开会话 |
| 行为还是老规则（如 P2 还在写用例、P6 还在逐条问） | 全局副本未更新 | 重跑 `node ai-tools/install.mjs --deploy-flowkit-only` 覆盖 `%USERPROFILE%\.codebuddy\` 下的旧副本 |
