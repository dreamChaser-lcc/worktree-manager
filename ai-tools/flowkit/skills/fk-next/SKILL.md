---
name: fk-next
description: flowkit 命令：把任务推进到下一阶段。当用户输入 /fk-next，或在 flowkit 任务进行中确认了技术方案（G1）、选择了是否启动测试角色、确认了验收结果（G2）并要求进入下一步时使用。
---

# fk-next：推进阶段

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量未展开时用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 读取当前状态

运行 `node <脚本> status [<任务ID>]`。

## 2. 处理阶段门控与测试分叉

- **处于 `P2-plan`（待确认 G1）**：
  - 向用户展示完整技术方案 `plan.md` 要点（范围、核心设计、改动文件、影响面与风险），用统一提问格式请用户确认（G1 只确认技术方案，不含测试用例）；
  - 用户明确确认后运行 `node <脚本> gate <任务ID> g1 --confirm` → `node <脚本> advance <任务ID>` 进入 `P3-implement`；
  - 用户有修改意见则更新 `plan.md` 重新确认。
- **处于 `P3-implement`（开发/调整已完成，待确认是否进入 P4 统一审查）**：
  - `flowkit-implementer` 返回后，主 agent **直接信任并转述**改动文件与诊断结果，**严禁重跑 lint/`git diff`/单测/读业务源码或自动跑 `graphify update`**，每次改完都停在 P3 汇报，**绝不擅自启动 `flowkit-reviewer`**；
  - 用户确认开始统一审查：运行 `node <脚本> advance <任务ID>` 进入 `P4-selfcheck`，派 `flowkit-reviewer` 统一静态审查（查出阻断项修复后自动增量复审闭环）；
  - 用户选择跳过静态审查：直接进入测试三选一（直接收尾则 `gate g2 --confirm` → `advance --to P6-wrapup`；运行 `flowkit-tester` 则 `advance --to P5-verify`）；
  - 用户继续提代码调整意见：留在 `P3-implement`，传 `resume` 唤醒原 `flowkit-implementer` 修改（若涉及补充接口或实质范围/逻辑变更，要求其改完顺手原地 `Edit` 同步 `plan.md` 与按需 `apidoc.md`），改完再次停在 P3 汇报。
- **处于 `P4-selfcheck`（静态审查已完成，待选择是否运行测试角色）**：
  - 确保代码审查阻断问题已清零并写入 `verification.md`；
  - 用统一提问格式向用户提供**测试三选一**：
    1. **直接开发收尾（跳过测试与用例生成）**：用户选此项后运行 `node <脚本> gate <任务ID> g2 --confirm`，再运行 `node <脚本> advance <任务ID> --to P6-wrapup` 直接跳到收尾；
    2. **派独立 `flowkit-tester` 仅生成测试用例 + 自测卡片 `self-test.json`（不开浏览器）**：运行 `node <脚本> advance <任务ID>` 进入 `P5-verify`，派出 `flowkit-tester`（`docs-only`）；
    3. **派独立 `flowkit-tester` 生成测试用例 + 自测卡片 + 开浏览器实测**：按 `/fk-test` 第 3 步先由主 Agent 完成一次打包 Pre-flight 就绪检查（含本地 dev server 端口归属探测与默认工具推荐），确认就绪后运行 `node <脚本> advance <任务ID>` 进入 `P5-verify`，派出 `flowkit-tester`（`with-browser`）。
- **处于 `P5-verify`（测试角色已执行完，待确认 G2）**：
  - 逐条列出所有待验证用例、未通过用例与遗留问题，用统一提问格式请用户确认是否接受；
  - 用户接受后运行 `node <脚本> gate <任务ID> g2 --confirm` → `node <脚本> advance <任务ID>` 进入 `P6-wrapup`；
  - 用户要求返工修复代码时运行 `node <脚本> advance <任务ID> --to P3-implement`（脚本会自动作废后续 Gate），**返工派发 `flowkit-implementer` / 复审 `flowkit-reviewer` / 复测 `flowkit-tester` 均须遵守 `references/cross-cutting.md` §6，传 `resume` 复用同会话内已有的同角色子 agent 实例，严禁重复新开**。

## 3. 常规阶段推进

无需门控拦截时直接运行 `node <脚本> advance <任务ID>`，告知用户新阶段并按 `references/phases.md` 执行。
