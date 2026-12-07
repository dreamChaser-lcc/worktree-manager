---
name: fk-done
description: flowkit 命令：收尾一个任务。当用户输入 /fk-done，或用户确认验收通过并说“可以收尾”“结束这个任务”“做完了”时使用。
---

# fk-done：收尾

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 确认验收已经通过

运行 `status <任务ID>`。

- 还没到 P6：说明还差哪些步骤，转到 `fk-next` 按流程走完。收尾前必须有 G2 确认。
- 已在 P6：继续。

## 2. 完成沉淀

按 `references/phases.md` 的 P6 小节：

1. 项目有自己的需求或测试文档时，更新它们。
2. 读任务目录的 `knowledge-draft.md`，把候选**逐条**用统一提问格式问用户（格式见 `references/cross-cutting.md`），推荐答案写“入库”并说明会写到哪。用户点头的才按 `references/knowledge.md` 写进任务目录下的 `knowledge/`；没有候选时直接说明“本次没有需要沉淀的内容”，不硬凑。知识库的完整路径是 `status` 返回的 `knowledgeDir`。
3. 向用户汇报沉淀了什么。

## 3. 结束任务

```
node <脚本> advance <任务ID>
```

阶段变为 `done`。

## 4. 最终汇报

向用户说明：

- 这个任务做了什么，改了哪些文件。
- 验收结果，以及仍待验证的项和原因。
- `测试用例与自测结果.md` 和 `verification.md` 的完整路径，方便以后回看。

不执行 git 提交、合并或部署；用户需要时再单独确认。
