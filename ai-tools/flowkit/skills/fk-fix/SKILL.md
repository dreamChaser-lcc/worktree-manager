---
name: fk-fix
description: flowkit 命令：开始缺陷修复轮次。当用户输入 /fk-fix，或明确要求按 flowkit 流程定位修复缺陷时使用。同一需求已有任务时不新建，直接追加修复轮次；静态优先定位归属，修完后由用户三选一决定是否启动独立测试角色 flowkit-tester。
---

# fk-fix：开始缺陷修复

用法：`/fk-fix [<缺陷ID或链接>] ["<标题>"]`，也可不带参数从上下文提取。
脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

**开始前必读 `references/cross-cutting.md` 与 `references/bug-fix.md`**。缺陷修复不走七阶段，需求任务的 `phase` 与 `G1/G2` 保持不变。

## 1. 查找同需求已有任务并开启轮次

1. 运行 `list`（若返回 `NOT_INITIALIZED` 先按 `fk-start` 初始化任务目录）。
2. 运行 `node <脚本> find --requirement "<需求名或平台任务ID>"`：
   - **已有需求任务**：不新建，确认并入后运行 `node <脚本> fix <任务ID> --severity <致命|严重|一般|轻微> [--note "<说明>"]`（已有未关闭轮次自动复用）；
   - **仅有独立缺陷任务**：询问是否 `fix --from <独立缺陷任务ID>` 归并；
   - **无任何任务**：询问先 `/fk-start` 建需求任务，还是 `create <任务ID> --title "<标题>" --type bug --standalone` 建独立缺陷任务。

## 2. 静态优先定位与判定归属（`locating`，不默认开浏览器）

1. **先读任务已有资料**：`input.md`、`plan.md`、接口文档、`self-test.json`、上一轮 `修复-第N轮.md` 及项目画像 `knowledge/profiles/<项目>.md`，已知信息绝不重问。
2. **优先静态查代码定性**：核对对应组件、数据流、条件渲染与接口定义。
   - **能直接定性根因与前后端归属**：跳过浏览器复现，把 `文件路径:行号` 或接口证据写入本轮 `修复-第N轮.md`，直接进入第 3 步；
   - **静态判不出需现场抓包/看 DOM**：无鉴权接口可先请求探测；**需要开 `Playwright MCP` 或 `ego` 前必须先用统一提问格式征得用户同意**；仍判不出时列排查清单请用户裁决；
   - **判为后端问题**：严禁写防御性兼容代码，写清证据与建议修法，直接转 `awaiting-confirm` 请用户确认“本次只交证据不改代码”。

## 3. 修复与静态自检（`fixing` → `verifying`）

1. 命中复杂缺陷阈值（改 ≥3 个文件、跨端/改接口字段、改共用组件/公共样式、多根因或多种改法）时，**先列改动方案经用户确认再动代码**。
2. 运行 `fix-status <任务ID> fixing` 实施最小修复，再转 `fix-status <任务ID> verifying` 跑 lint/诊断与代码走查（留 `文件:行号` 证据，确认无防御性吞异常与调试残留），将根因、改动点、静态验证证据、影响范围写入 `修复-第N轮.md`（来自 TAPD 的缺陷**必须附可点击 Markdown 链接**，严禁只写纯数字 ID）。

## 4. 汇总与「测试三选一」确认（`awaiting-confirm`）

运行 `fix-status <任务ID> awaiting-confirm`，向用户一次汇总根因、改动文件与静态自检结论，并用统一提问格式提供**与需求开发一致的三选一**：
- **选项 ①：接受修复并直接关闭本轮**（不跑测试角色）；
- **选项 ②：派独立 `flowkit-tester`（`docs-only`）更新本轮核心自测要点与 `self-test.json`（不开浏览器）**；
- **选项 ③：派独立 `flowkit-tester`（`with-browser`）更新自测卡片并开浏览器实测验证**（选此项后按 `/fk-test` 第 3 步先由主 Agent 完成一次打包 Pre-flight 检查：按场景默认推荐 `ego-browser` 或 `Playwright MCP`、探测本地端口与归属目录、确认账号后再派出）。

按用户回复执行：
- 选 **①**：直接运行 `node <脚本> fix-close <任务ID> --confirm`；
- 选 **② 或 ③**：派出独立子 agent **`flowkit-tester`**（场景 `bug`，当前第 N 轮，对应 `docs-only` 或 `with-browser`）更新 `self-test.json` 及回归验证记录，汇报结果经用户确认后执行 `node <脚本> fix-close <任务ID> --confirm`；
- 用户有修改意见：回 `fix-status <任务ID> fixing` 返工。

## 5. 收尾

- 若本轮有新知识库候选，合并成一张编号清单用 **1 个**统一提问打包确认入库（无候选直接略过，不硬凑）；
- 需要回写 TAPD 时，先展示“TAPD 回写内容”经用户确认后再调 MCP。
