# 与 worktree-manager 平台的关联

## 原则：只读快照、松耦合

- flowkit 任务独立存放在 flowkit 任务目录中，仅在建任务（`create --requirement`）和手动 `refresh` 时从平台**只读抄一份快照**到 `task.json`。
- **不反向绑架平台**：flowkit 只调平台查询接口，**不调用任何创建、删除或需求状态（`lifecycle` / `stageTag`）修改接口**，需求状态由用户自己在平台控制。关闭平台或删除 worktree 后，flowkit 的方案与记录依然完整可读。

## 建立任务时的关联处理

运行 `create <任务ID> --title "<标题>" --requirement <需求名或平台任务ID>`：

| 平台返回 | 脚本结果 | 做法 |
| --- | --- | --- |
| 精确匹配到唯一需求 | `linked: true`（写入快照） | **不在此停顿等确认**：一句话向用户汇报已关联的需求名、分支、需求链接（如有）与涉及项目，直接继续往下进入 P1 |
| 匹配到多个 | `MULTIPLE_MATCH`（含候选列表） | 用统一提问格式让用户选，选定后 `link <任务ID> --requirement <平台任务ID>` |
| 未找到 | `NOT_FOUND` | 问用户是换关键词重新 `link`，还是手工提供项目路径（`set <任务ID> repos <json>`） |
| 平台未启动 | `PLATFORM_UNREACHABLE` | 请用户确认是否先启动平台再 `link`，或直接手工登记项目路径 |

## 快照字段与刷新

- 快照包含：平台任务 ID、需求名、需求链接（`requirementUrl`）、开发分支、阶段标签、各项目主仓库与本次 worktree 路径、git 远程地址、抄取时间。
- 若平台侧增减了项目或更换了分支，运行 `refresh <任务ID>` 更新快照；若平台已删除该需求，脚本返回 `REQUIREMENT_DELETED` 并保留旧快照供继续查阅。
