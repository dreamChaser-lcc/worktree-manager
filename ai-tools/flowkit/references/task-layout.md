# 任务目录与命令

## 存放位置

- 任务目录在初始化时选择一次，之后不再更改；位置记录在 `~/.flowkit/config.json`。
- 初始化时如果 worktree-manager 平台在运行，默认建议放在平台数据目录下的 `flowkit/`。
- 任务目录不放进任何业务仓库。
- 任务目录本身是一个 git 仓库（主仓库的子模块）。里面的 `tasks/` 和 `knowledge/` 会进版本库，**提交由用户手动做**：先在任务目录里提交并推送，再回主仓库提交子模块指针。flowkit 不执行任何 git 操作。

## 目录结构

```
<任务目录>/
├── README.md
├── workspace.json          最近操作的任务
├── knowledge/              统一知识库，所有任务共用（见 references/knowledge.md）
│   ├── INDEX.md
│   ├── verify-env.md       可选：私有集群域名、本地 hosts 与登录态注入规则（按需创建，不入公开仓）
│   ├── profiles/<项目名>.md
│   └── lessons/<类别>.md
└── tasks/
    └── <任务ID>/
        ├── task.json       状态：类型、阶段、验收等级、缺陷等级、轮次、Gate、需求快照、项目路径、历史
        ├── self-test.json  自测信息（访问入口、环境与测试账号、安全约定、核心自测要点），平台渲染为「自测信息」交互卡片
        ├── input.md        原始输入（bug 任务由缺陷模板生成；缺陷轮次只留一行索引）
        ├── plan.md         完整技术方案（需求轮 P2 产出，G1 确认）
        ├── apidoc.md       按需生成：精简增量接口契约（仅涉及接口新增/变更时由 P1 产出，顶部含原文链接）
        ├── verification.md 静态代码审查与自检记录（需求轮 P4 产出）
        ├── 测试用例与自测结果.md   测试用例与验收结论（按需生成：仅在启动 flowkit-tester / fk-test 时创建）
        ├── knowledge-draft.md     知识库候选，P6 打包一次确认后入库
        ├── handoff.md      跨会话接力临场笔记（/fk-handoff 按需生成）
        ├── assets/         截图与附件图片目录（按需创建，文档中用 ![说明](assets/xxx.png) 引用）
        └── 修复-第N轮.md    缺陷轮次的唯一记录：快照、归属、根因、方案、改动、验证、TAPD 回写
```

独立缺陷任务（`taskType: bug`，`--standalone` 创建）初始只有 `task.json`、`input.md`、`self-test.json`、`修复-第1轮.md`。需求任务初始也不预置空白的 `测试用例与自测结果.md`，只有在代码完成后选择运行 `flowkit-tester`（或手动调用 `/fk-test`）时才按模板创建。

两份记录的分工：`测试用例与自测结果.md` 回答“需求做对了没有”，`verification.md` 回答“代码本身有没有问题”。`status` 命令会返回这些文件的完整路径（`files`）和知识库的完整路径（`knowledgeDir`）。知识库目录不存在时，`init`、`create`、`status` 会自动建好骨架。

`task.json` 的字段：

| 字段 | 含义 |
| --- | --- |
| `phase` | 当前阶段，取值见 `references/phases.md` |
| `taskType` | 任务类型：`requirement` 需求开发 / `bug` 缺陷修复 |
| `bugSeverity` | 缺陷等级：`致命` / `严重` / `一般` / `轻微`；需求任务为 `null`；多轮时取最高一档 |
| `roundList` | 轮次列表：每轮 `{ round, type, status, severity, startedAt, finishedAt, note }`；需求任务第 1 轮是需求，之后每次缺陷修复追加一轮；需求任务的阶段和 Gate 不因缺陷轮次改变 |
| `mergedInto` | 该独立缺陷任务已被并入哪个任务（归并后保留这个标记，目录由用户确认后删除） |
| `verifyLevel` | 验收等级：`L0` / `L1` / `L2`，方案阶段确定 |
| `gates.g1` / `gates.g2` | 方案确认、验收确认是否已由用户确认 |
| `requirement` | 平台需求的快照；删除平台需求后仍然保留 |
| `repos` | 涉及的项目：名称、主仓库地址、本次 worktree 路径、git 远程地址 |
| `history` | 阶段流转和 Gate 确认记录 |

## 任务 ID

- 用户指定就用用户的；没指定时用 `T-<yyyyMMdd>-<简短英文或拼音>`，并告知用户。
- 只能包含字母、数字、点、下划线、连字符。

## 命令速查

脚本路径：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`。所有命令成功时输出 JSON。

| 命令 | 作用 |
| --- | --- |
| `init [--dir <目录>]` | 初始化；已初始化则保持不变 |
| `create <任务ID> --title "<标题>" [--type requirement\|bug] [--severity <等级>] [--requirement <需求名或任务ID>] [--standalone]` | 建任务，可同时关联平台需求；bug 任务用缺陷模板生成 `input.md`；同需求已有任务时拒绝创建（`EXISTING_REQUIREMENT_TASK`），`--standalone` 才会建独立缺陷任务 |
| `link <任务ID> --requirement <需求名或任务ID>` | 给已有任务关联或更换平台需求 |
| `find --requirement <需求名或任务ID>` | 查这个平台需求下已有哪些任务（建任务前先查，避免同需求两个任务） |
| `fix <任务ID> [--severity <等级>] [--from <源任务ID>] [--note "<说明>"]` | 在需求任务上开缺陷修复轮次（状态 `locating`），不改阶段和 Gate；`--from` 吸收之前建的独立缺陷任务 |
| `fix-status <任务ID> <locating\|fixing\|verifying\|awaiting-confirm>` | 推进当前缺陷轮次的状态 |
| `fix-close <任务ID> --confirm` | 用户确认后关闭当前缺陷轮次；需求任务阶段不变，独立缺陷任务置为完成 |
| `list` | 列出全部任务 |
| `status [<任务ID>]` | 查看阶段、Gate、下一步和任务文件的完整路径；省略 ID 时取最近操作的任务 |
| `advance <任务ID> [--to <阶段>]` | 推进到下一阶段，或回退到更早的阶段 |
| `gate <任务ID> <g1\|g2> --confirm` | 用户确认后置位 Gate |
| `set <任务ID> verifyLevel <L0\|L1\|L2>` | 设置验收等级 |
| `set <任务ID> bugSeverity <致命\|严重\|一般\|轻微>` | 设置缺陷等级，只对 bug 任务有效 |
| `set <任务ID> repos <json文件>` | 平台不可用时手工登记项目路径 |
| `refresh <任务ID>` | 重新从平台抄一次快照 |

## 手工登记项目路径

平台不可用或需求不在平台时，准备一个 JSON 文件后用 `set ... repos` 写入：

```json
[
  {
    "name": "项目名",
    "mainRepoPath": "D:/path/to/main-repo",
    "worktreePath": "D:/path/to/worktree",
    "remoteUrl": "git@example.com:group/repo.git"
  }
]
```

## 返回码

- `GATE_NOT_CONFIRMED`：需要用户确认对应的 Gate。
- `PLATFORM_UNREACHABLE`：平台未启动，改用手工登记。
- `NOT_FOUND` / `MULTIPLE_MATCH`：需求没找到或匹配到多个，见 `references/platform-link.md`。
- `REQUIREMENT_DELETED`：平台上已删除该需求；任务里的快照仍然可用。
