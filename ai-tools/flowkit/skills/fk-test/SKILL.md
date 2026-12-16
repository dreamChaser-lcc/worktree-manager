---
name: fk-test
description: flowkit 命令：单独启动独立测试与验收角色（flowkit-tester），为已完成开发的需求任务或缺陷修复轮次生成《测试用例与自测结果.md》、更新平台「自测信息」卡片 self-test.json，并按需执行浏览器实测验证。当用户输入 /fk-test，或在代码写完后要求单独生成测试用例、整理自测信息、跑浏览器验收时使用。
---

# fk-test：独立测试、自测卡片与浏览器验收

用法：`/fk-test [<任务ID>]`
脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

本命令用于**单独调度独立测试角色 `flowkit-tester`**（无论是在开发/修复刚结束时触发，还是当时跳过了测试、事后想补生成测试用例与自测卡片或跑浏览器实测）。

## 1. 定位目标任务与场景

1. 运行 `node <脚本> status [<任务ID>]`（未传 ID 时取最近任务；若需核对可先 `list`）。
2. 判断当前测试目标：
   - 若存在未关闭的缺陷轮次（或 `taskType === 'bug'`，或用户明确指定测最近一轮缺陷修复）：场景为 `bug`（目标文件：`self-test.json` + `修复-第N轮.md`）；
   - 否则场景为 `requirement`（目标文件：`测试用例与自测结果.md` + `self-test.json`）。若任务正处于 `P4-selfcheck`，可先 `node <脚本> advance <任务ID>` 推进到 `P5-verify`。

## 2. 确认测试模式（若用户尚未指明）

若用户调用 `/fk-test` 时未明确是否开浏览器，先用 `references/cross-cutting.md` 的统一提问格式让用户二选一：
- **模式 A（`docs-only`，默认推荐）**：**仅生成全量测试用例 + 代码走查 + 更新 `self-test.json` 自测卡片，不开浏览器**；
- **模式 B（`with-browser`）**：**生成全量测试用例 + 更新自测卡片 + 开浏览器实测验证**。

## 3. 模式 B 专属：主 Agent 一次打包 Pre-flight 就绪检查（防子 Agent 反复折返）

当用户选了 **`with-browser`** 时，**主 Agent 必须在派发 `flowkit-tester` 之前先做完前置检查**（详见 `references/verification.md`）：

1. **读取私有环境规则与项目画像**：优先读取 `<knowledgeDir>/verify-env.md`（若存在：获取集群域名映射、prod→pre 改写规则、本地 hosts 规律、后台跳板登录页与 H5 根域 Cookie 规则）及 `knowledge/profiles/<项目名>.md`、`input.md`、`self-test.json`。
   - **自动推导目标 URL 与登录参数**：
     - 缺陷模式（TAPD 驱动）：从 TAPD 内容/链接提取 URL、集群标识、租户 ID 与 H5 `UserID`（命中 `prod` 按 `verify-env.md` 自动映射到 `pre`）；
     - 开发自测模式（代码驱动）：按项目类型（后台/H5）+ 当前 worktree 运行端口 + `git diff` 改动路由，拼出同根域本地 hosts 地址（涉及 Cookie 共享/注入时不用 `localhost`），并按「本次对话/TAPD → `self-test.json` → `verify-env.md` 默认值 → 询问」确定 H5 `UserID` 与租户 ID。
2. **本地 Dev Server 端口与归属目录探测**（仅目标 URL 为 `localhost` / `127.0.0.1` / 本地自定义 dev 域名时执行；测远端测试环境直接跳过）：
   - 无侵入探测目标端口是否正在监听，并核对监听进程命令行/工作目录是否属于**当前需求的 worktree 路径**；
   - **已起且属于当前 worktree**：直接标记就绪；
   - **端口未起**：准备项目精确启动命令，交用户在下方一次确认中二选一（① 用户自己起完回复“继续” / ② 授权 AI 临时在后台启动，测完自动关）；
   - **端口被主仓库或其他旧 worktree 占用**：**强制告警拦截**（列出占用进程 PID 与实际目录，严防测成旧分支代码），等用户处理或切换端口后再继续。
3. **按场景自动推荐浏览器工具**：
   - 需要登录态的管理后台 / 业务站点：**默认优先推荐 `ego-browser`**（复用已有登录态与多 Profile）；
   - 纯免登 URL 或需无痕隔离测试的场景：推荐 **`Playwright MCP`**。
4. **打包一次确认（5 项测试信息）**：将「① 推荐浏览器工具（含 `ego` Profile 名）、② 自动推导出的目标访问 URL（含集群与环境映射说明）及本地服务状态、③ 登录策略（后台同根域复用 / H5 将注入的 Cookie 键名与 `UserID` 来源）、④ **是否生成验证截图（默认：否，纯文本 DOM 快照 + 接口 + 控制台核对以省 Token；如需视觉留图请回复『要截图』；遇报错或接口返回异常需定责留证时仍可选择性留 1 张关键现场图）**、⑤ 已知测试账号与安全约定摘要（及是否允许将敏感凭据写入 `self-test.json`）」**合并为一次统一提问确认**。全部就绪后再进入第 4 步！

## 4. 派发独立 `flowkit-tester` 子 Agent 执行

向 `flowkit-tester` 传入完整且已就绪的上下文（在独立上下文中一气呵成执行，不撑爆主会话）：
- 插件目录绝对路径（供读取 `references/verification.md` 与 `references/self-test.md`）；
- 任务目录绝对路径（`taskDirectory`）与文件路径映射（`files.cases`、`files.selfTest`、`input.md`、`plan.md` 或 `修复-第N轮.md`）；
- 涉及项目清单、当前 worktree 路径、知识库目录路径（`knowledgeDir`）；
- 执行模式（`docs-only` 或 `with-browser`）与场景（`requirement` / `bug` 第 N 轮）；
- 若为 `with-browser`：附带已确认的浏览器工具（`ego-browser` + Profile 名 / `Playwright MCP`）、已验证就绪的目标访问 URL、`verify-env.md` 对应的登录策略（后台跳板登录页 或 H5 根域 Cookie 键名与目标 `UserID`）、**截图开关（`captureScreenshots: false | true`，默认 `false`）**及测试账号。

## 5. 中途登录态挂起接管 & 最终汇总确认

- **若 `flowkit-tester` 因登录态失效/租户不对挂起返回**：保持浏览器窗口打开，主 agent 用统一提问格式让用户三选一（① 用户在当前窗口手动登录/切租户后回「继续」，重派/恢复 `flowkit-tester` 续跑；② 换用另一个已有 `ego` Profile；③ 降级为 `docs-only`，保留用例与 `self-test.json` 供人工自测）。
- **收到完整测试报告后**：
  1. 若测试期间启动过 AI 托管的临时后台 dev server，立刻清理关闭并告知用户；
  2. 将新发现的环境/账号/经验候选追加到任务目录 `knowledge-draft.md`；
  3. 一次性向用户汇报生成/更新的文件路径（`测试用例与自测结果.md`、`self-test.json`、截图清单）及全部用例统计（通过 / 未通过 / 待验证）：
     - 若存在 `❌ 未通过` 项：逐条列出复现现象、接口/控制台证据与截图路径，请用户拍板是 **打回 `flowkit-implementer` 定点修复后再复测**，还是 **先记录遗留**；
     - 若任务正处于 `P5-verify` 且用户接受验收结果：运行 `gate <任务ID> g2 --confirm` → `advance` 进入 `P6-wrapup`；
     - 若处于缺陷轮次 `awaiting-confirm` 且用户接受：运行 `fix-close <任务ID> --confirm`；
     - 若是为已收尾（`done`）任务补跑：直接汇报文档与平台「自测信息」卡片已就绪。
