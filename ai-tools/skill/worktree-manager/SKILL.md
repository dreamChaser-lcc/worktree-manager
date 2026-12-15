---
name: worktree-manager
description: |
  操作本地 worktree-manager 平台（http://127.0.0.1:5210）：一站式创建需求任务与 git worktree、查询任务与依赖状态、操作 herdr 终端。
  Use this skill ONLY when the user explicitly asks to (or invokes /worktree-manager, or is inside the platform's 需求管家 session):
  - 新建需求任务 / 建个需求 / 帮我建需求任务 / 创建需求任务
  - 拉个 worktree / 开一个开发目录 / 给这个需求建 worktree
  - 打开或关闭 herdr 终端 / 查需求状态与依赖进度
  - create requirement task / open in herdr / worktree status

  Do NOT use this skill when:
  - 用户只是在 CLI 中粘贴了 TAPD 链接或需求文本（用于查看、分析、评审、排查 bug、问问题或开发），但没有明确要求“建需求 / 创建需求任务 / 建 worktree”；
  - 用户正在执行 /fk-start、/fk-fix 或常规代码开发与缺陷修复。

  策略：Skill 优先（按需加载、最省 token），直接通过随包脚本或 HTTP 接口调平台；仅在无命令行能力的客户端才使用 MCP 兜底。
---

# worktree-manager 建需求极简流程（Skill 优先）

> 维护约定：若本流程、参数或接口发生变更，请同步更新 `docs/创建需求使用用例.md`。

本地平台默认跑在 `http://127.0.0.1:5210`（无鉴权）。**平时无需开启常驻 MCP（避免每轮对话消耗 Schema token），直接用本 Skill 的两步极简流程直调平台接口即可；建完即收尾。**

> 脚本路径：用户级全局安装位于 `%USERPROFILE%\.codebuddy\skills\worktree-manager\scripts\requirement-cli.mjs`（仓库内为 `ai-tools/skill/worktree-manager/scripts/requirement-cli.mjs`）。

## 第一步：查齐信息 + 一次性汇总确认

1. **提取标题与链接（默认不调 TAPD MCP）**：
   - 优先直接从用户输入文本中提取「需求标题」与「需求链接（如有）」（用户通常会整段粘贴“标题 + 链接”）。
   - **禁止未经确认擅自调用 TAPD MCP**（避免无谓消耗 token）；如果用户只贴了裸链接、未提供需求标题，先在确认清单里询问「请直接提供需求名称，或确认是否允许我调用 TAPD MCP 拉取」。
2. **一次拉齐本机环境**：运行极简脚本（或直接 `GET http://127.0.0.1:5210/api/agent-commander/prepare-requirement`）：
   ```bash
   node <脚本路径>/requirement-cli.mjs prepare
   ```
   一次拿到：
   - 本机 `git config user.name` 推荐的分支前缀与格式（`<gitUser>/<MMDD>_<short_name>`，不要写死个人姓名）；
   - 本机常用项目仓库列表及每个仓库的默认基线分支（如 `origin/master`）；
   - 最近需求列表（防重）。
3. **一次性汇总 7 项请用户确认**（不要分好几轮问，全部拼成一份清晰清单让用户回「是」即可）：
   - **需求标题 & 需求链接**（原样保留）
   - **涉及项目**（用户已指明则直接列出；未指明则从常用项目列表推荐或请用户确认）
   - **开发分支名**（用户给了按用户给的；没给则按 `<gitUser>/<MMDD>_<英文简名>` 推荐）
   - **是否创建 worktree**（默认「是」，也可选择暂不建）
   - **分支模式与各项目基线分支**（默认「新建分支 `new`」，逐项目列出默认基线如 `project-a ← origin/master`，支持按项目单独修改；若签出已有分支则为 `existing`）
   - **依赖策略**（默认「独立安装 `install`」——Windows 升级后不支持共享目录，不再推荐 `share`；可选 `skip` 不处理）
   - **初始阶段**（默认「待开发」，可选「开发中」）

## 第二步：确认后一步创建 + 干净收尾

用户确认（或微调某项）后，将 JSON 参数写入临时文件并执行（或直接 `POST http://127.0.0.1:5210/api/agent-commander/create-requirement-one-stop`）：

```bash
node <脚本路径>/requirement-cli.mjs create --file <payload.json>
```

参数 JSON 示例：
```json
{
  "requirementName": "【示例】商品列表支持筛选导出",
  "requirementUrl": "https://www.tapd.cn/10000000/story/detail/1000000000000000001",
  "branchName": "zhangsan/1215_goods_filter",
  "projectList": [
    { "projectName": "project-a", "baseRef": "origin/master" },
    { "projectName": "project-b", "baseRef": "origin/test" }
  ],
  "createWorktree": true,
  "branchMode": "new",
  "dependencyStrategy": "install",
  "stageTag": "待开发"
}
```

- 支持直接传 `projectName`（平台自动解析常用仓库路径），也支持逐项目覆盖 `baseRef` / `branchMode` / `createWorktree` / `dependencyStrategy`；
- 接口会一次完成：防重 → 写需求任务 → 为每个项目创建 worktree + 后台独立安装依赖 + 关联任务 → 生成 `.code-workspace`。

**创建完成后的硬边界**：
- 只汇报任务 ID、各项目 worktree 路径、基线分支、依赖安装状态与工作区文件路径，**到此结束**；
- **不要询问或自动开启 `/fk-start`**，也**不要在当前会话里直接开始需求开发**（后续开发请在平台「Agent 工作台 → 需求开发与修复」对应需求下单独启动开发 Agent）。

## 其他常用查询与禁止事项

- 查需求列表：`GET /api/requirement-tasks?status=all&page=1&pageSize=20`
- 查分支与依赖：`GET /api/requirement-tasks/<taskId>/locate` 与 `/dependency-check`
- **禁止事项**：禁止调用任何删除需求、删除 worktree、清空历史接口。
