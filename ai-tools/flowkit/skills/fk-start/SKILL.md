---
name: fk-start
description: flowkit 命令：开始一个需求任务。当用户输入 /fk-start，或给出一个新需求并希望按工作流处理，例如说“按工作流做这个需求”“开发这个需求”“开始做这个 Figma”时使用。
---

# fk-start：开始任务

用法：`/fk-start <任务ID> "<标题>"`，也可以不带参数，由对话内容里提取。

脚本：`${CLAUDE_PLUGIN_ROOT}/scripts/flowkit.mjs`（变量没有被替换成实际路径时，用 flowkit 目录下的 `scripts/flowkit.mjs`）。

## 1. 确认任务目录

先运行 `init --print-only`（只给出建议位置，不创建任何文件）。

- 返回 `alreadyInitialized`：直接使用，不再询问位置。
- 返回建议的 `workspaceDir`（默认是 worktree-manager 数据目录下的 `flowkit/`）：把它告诉用户并等确认。
  - 用户同意：运行 `init --dir <该目录>`。
  - 用户要换位置：运行 `init --dir <用户指定的目录>`。
  - 位置一经确定不再更改；确需更换要用户明确同意并加 `--force`。

## 2. 建任务

- 任务 ID：用户给了就用；没给就生成 `T-<yyyyMMdd>-<简短名称>` 并告知。
- 标题：用用户的需求标题。
- 需求名：用户提到某个需求名或平台任务时，加 `--requirement`。

```
node <脚本> create <任务ID> --title "<标题>" [--requirement "<需求名或平台任务ID>"]
```

根据返回的 `requirementLink` 处理，规则见 `references/platform-link.md`：

- `linked: true`：把关联到的需求名、分支、涉及项目列给用户确认。
- `MULTIPLE_MATCH`：把候选列表给用户选，确认后运行 `link <任务ID> --requirement <平台任务ID>`。
- `NOT_FOUND` / `PLATFORM_UNREACHABLE`：询问用户是换个名字再关联（`link`），还是手工提供项目路径；手工路径按 `references/task-layout.md` 写入。
- `EXISTING_REQUIREMENT_TASK`：这个需求已经有任务（返回 `taskList`）。不要换任务 ID 重试；把已有任务列给用户，转到那个任务继续；同需求再次出缺陷时转 `/fk-fix` 开修复轮次。

## 2.1 查同需求的旧缺陷任务

`requirementLink.linked` 为 true 时，运行：

```
node <脚本> find --requirement <平台任务ID>
```

返回的 `taskList` 里如果有 `taskType: bug` 的独立缺陷任务（一般是先 `/fk-fix` 建的），**用统一提问格式问用户要不要并进这个需求任务**：

- 用户同意并进：运行 `fix <需求任务ID> --from <缺陷任务ID> --severity <该任务等级>`；然后把缺陷任务 `input.md` 的“缺陷快照”追加到需求任务 `input.md` 的 `## 第 N 轮 缺陷修复`，方案、用例、自检按轮追加小节；核对内容都在后删除缺陷任务目录。
- 用户不同意：保留独立缺陷任务，告诉用户它会单独出现在平台任务列表里。

`taskList` 里如果有的是 `taskType: requirement` 的任务，不要动它，提示用户已经有任务、继续用那个。

## 3. 登记输入

填写任务目录下的 `input.md`：

- Figma 链接，逐条写出节点 ID。
- 接口文档路径或链接。
- 用户的文字说明、截图路径。
- 用户明确提出的要求，逐条列出，不要改写。
- 用户说过的测试限制，原样记入“测试安全约定”；没说就写“无”，不要自己编。
- 涉及的项目。

如果用户一开始就给了访问地址、测试账号、安全限制或前置条件，可先记入 `input.md`，并在 P2 预填进 `self-test.json`（见 `references/self-test.md`）。

信息缺得无法开展时先问用户；能开始调研的不要反复追问。向用户提问一律用 `references/cross-cutting.md` 的统一提问格式。

## 4. 推进到调研

`advance <任务ID>` 进入 P1。先按 `references/phases.md` 的 P1 小节读任务目录下的知识库（`status` 返回的 `knowledgeDir`），用一句普通汇报告诉用户这次参考了哪些；再做需求澄清（调用 `grilling` skill 逐轮提问，结论写入 `input.md` 的“需求澄清结论”），然后调研。开始改代码之前必须经过 G1。
