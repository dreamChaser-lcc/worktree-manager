---
name: fk-done
description: flowkit 命令：收尾一个任务。当用户输入 /fk-done，或在 flowkit 任务验收确认通过后要求完成沉淀收尾时使用。
---

# fk-done：收尾

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 核对阶段与 Gate

运行 `node <脚本> status [<任务ID>]`：
- 若在 `P4-selfcheck` 且用户已明确选择“跳过测试生成直接收尾”：先运行 `gate <任务ID> g2 --confirm` 与 `advance <任务ID> --to P6-wrapup`；
- 若尚未到达 `P6-wrapup` 且未完成 G2 确认：说明还差哪一步，转 `fk-next` 按流程走完；
- 已在 `P6-wrapup`：继续第 2 步。

## 2. 经验沉淀（打包一次确认，禁止逐条刷屏）

按 `references/phases.md` 的 P6 小节与 `references/knowledge.md`：
1. 若项目仓库自身有变更/需求文档维护惯例，按需同步。
2. 读取任务目录 `knowledge-draft.md`：
   - **没有候选**：直接汇报“本次没有需要额外沉淀的知识库内容”，不硬凑，直接进入第 3 步；
   - **有候选**：将全部候选**合并成一张编号清单**（1、2、3… 写清内容摘要与目标写入文件），仅发起 **1 个**统一提问请用户一次性确认（推荐答案“全部入库”，用户也可指定“仅 1、2 入库”或“跳过”）。
3. 按用户回复将确认的条目写入 `knowledgeDir`（`profiles/` 或 `lessons/`）并更新 `INDEX.md`。

## 3. 结束任务与最终汇报

运行 `node <脚本> advance <任务ID>` 使阶段变为 `done`，向用户简洁汇报：
- 本次完成的核心改动与修改文件列表；
- 静态自检与测试结果摘要（如有未验证/遗留项一并说明）；
- 已生成记录文件的完整路径（`plan.md`、`verification.md`，以及若执行过测试角色的 `测试用例与自测结果.md` 和 `self-test.json`）。

不自动执行 git 提交/推送/合并，也不自动修改 worktree-manager 平台需求状态。
