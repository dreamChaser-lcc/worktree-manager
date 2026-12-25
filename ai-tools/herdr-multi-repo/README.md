# Herdr App Multi-Repo Review Mod

专为 `worktree-manager` 的**单需求多仓库目录结构**（例如 `workspaces/<需求名>/{userlive, vzanlivemobile, ...}`）打造的 [Herdr App](https://github.com/herdrdev/herdr-app) 桌面端原生扩展（Mod）。

解决痛点：当你在 Herdr App 中以某个子仓库（如 `userlive`）作为 Agent 工作目录，但 Agent 跨目录修改并提交了同级仓库（如 `vzanlivemobile`）的代码时，原生右侧 `Files` / `Changes` 面板只绑定当前单仓且提交后变空。本 Mod 在右上角新增一个 **`Multi-Repo`** 面板，一站式聚合查看同需求下所有兄弟仓库的**未提交变动、本分支 Commits、Diff 和源码文件树**。

---

## 一、核心功能

1. **多仓库自动发现**
   - 自动检测当前聚焦终端所在的 Git 仓库及其父目录；若父目录下存在 `2 ~ 12` 个含 `.git`（目录或 worktree `.git` 文件）的非隐藏子目录，自动聚合全部兄弟仓库。
   - 若当前终端就在父目录，直接扫描其子仓库；普通单项目目录自动回退为单仓显示。
2. **`Changes & Commits` 视图（只读 Review）**
   - 按仓库分组展示：当前分支名、`cwd` 标记、未提交变动数徽章（`NΔ`）、领先主干提交数徽章（`Nc`）。
   - **UNCOMMITTED**：展示每个仓库未提交的改动文件（`M` / `A` / `D` / `?` 及 `+`/`-` 行数），点击查看工作区 Diff；每行右侧提供 **`↺` 撤回按钮**（未提交 Diff 顶栏也提供 **`撤回`** 按钮），点击弹出模态确认框后支持还原已跟踪文件或删除未跟踪新文件。
   - **COMMITS**：自动探测主干分支（`origin/master` → `origin/main` → `master` → `main`），优先展示本分支领先主干的所有 Commits（若无领先则展示最近 10 条）。点击 Commit 展开改动文件列表，点击文件查看该 Commit 的精准 Diff。
3. **`Files` 视图（多仓代码浏览与跨仓搜索）**
   - 所有兄弟仓库作为顶级可展开节点，懒加载目录树（自动跳过 `.git`、`node_modules`），带 Git 状态角标。
   - 顶部输入框支持**跨所有子仓模糊搜索文件名**，点击文件直接预览语法高亮源码。
4. **内联 + 大屏 Review 预览、全文 Diff、页内搜索、右侧改动概览条与跳转源文件**
   - 点击文件在右侧面板内直接预览 Diff / 源码，顶部支持 **`← 返回`**、**`搜索`（支持 `Ctrl+F` 展开、`Esc` 收起、`Aa` 大小写开关、`Enter` / `Shift+Enter` 与 `↑`/`↓` 逐个居中跳转）**、**`↑` / `↓` 改动块跳转**、**`全文` / `全文 ✓`**（一键切换 `-U99999` 全文对比与默认 `-U3` 精简对比）、**`源文件` / `← Diff`** 双向切换与 **`↗ 大屏`**（弹出宽屏模态窗口，`Esc` 关闭）。
   - Diff 增删行采用高对比度绿/红底色 + 左侧 3px 彩色竖条 + `+`/`−` 符号列；支持**行级点选 / `Shift+点击` 连选 + `Ctrl+C` 一键复制纯代码**（自动剥离行号和 `+`/`−` 前缀），顶栏也提供 **`划词` / `划词 ✓`** 按钮一键切到只读编辑器自由划选任意字符；搜索命中行会高亮展示并在右侧 IDE 风格**改动概览条（Overview Ruler）**同步标出亮黄色命中位置（点击任意色块直接居中跳转）；源文件预览搜索会自动选中命中词并定位。
5. **`Trace` 思考链路与消耗检查器面板（独立运行，不依赖平台后端）**
   - 自动跟随当前聚焦终端目录读取本地 `~/.codebuddy/projects/*.jsonl` 与 `~/.claude/projects/*.jsonl`（复用与 Web 端同源的零依赖 `session-trace-parser.mjs`），即使未启动 `worktree-manager` 服务也可独立工作。
   - 顶栏展示整会话总积分、累计 Token、平均缓存命中率，支持「最新在前 / 时间正序」、自动刷新与同目录历史会话切换。
   - 每轮问答卡片支持点击 **`检视 (N步) ↗`** 弹出 `1060×740` 原生大屏工程检查器弹窗（左列步骤导航目录 + 仅异常步筛选，右列完整思考正文、工具入参/输出与单步积分/缓存明细；支持 `←` / `→` 切轮与 `Esc` 秒关）。

---

## 二、目录结构

本插件源码已随 `worktree-manager` 仓库一起版本化管理，位于 `ai-tools/herdr-multi-repo/`：

```text
ai-tools/herdr-multi-repo/
├── README.md                                  本说明文档
├── install.ps1                                Windows 一键安装与布局切换脚本
├── mods/
│   ├── multi-repo/                            核心多仓 Review 面板 Mod
│   │   ├── main.js
│   │   ├── mod.json
│   │   └── multi-repo.svg
│   ├── agent-trace/                           独立运行的 Agent 思考链路与消耗检查器 Mod
│   │   ├── main.js
│   │   ├── mod.json
│   │   ├── trace.svg
│   │   ├── trace-cli.mjs
│   │   └── session-trace-parser.mjs
│   └── tabs-multirepo/                        顶部栏克隆 Mod（在 Files / Changes 旁加 Multi-Repo 与 Trace 按钮）
│       ├── main.js
│       └── mod.json
└── layouts/
    └── workbench-multirepo.json               零第三方依赖布局（Files/Changes 使用 Herdr 官方内置面板 + Multi-Repo）
```

> **运行时位置**：Herdr App 实际读取的是本机用户目录 `~/.config/herdr-app/`（Windows 为 `C:\Users\<用户名>\.config\herdr-app\`）。修改仓库源码后重新跑一次 `install.ps1` 即可热更新生效。

---

## 三、前置依赖与相关 GitHub 仓库

### 1. 必需依赖（核心运行环境）

| 依赖 | 说明 | GitHub / 官网 |
| --- | --- | --- |
| **Herdr App** | 桌面端主程序（基于 GPUI，支持 `mods/` 和 `layouts/` 热重载） | https://github.com/herdrdev/herdr-app |
| **Herdr Core (`hc`)** | Herdr 底层持久终端运行时（通常随 Herdr App 一起安装） | https://github.com/herdrdev/herdr-core |
| **Git** | Mod 通过 `git` CLI 读取状态、Commit 历史与 Diff | https://git-scm.com/ |

> **注意**：本 Mod 是给桌面端 **`herdr-app`** 用的（Mod 机制），**不是** TUI 版 `herdr` 的 `herdr plugin install` 插件。本布局已实现**零第三方 Mod 依赖**（`Files` 和 `Changes` 均使用 Herdr App 官方内置面板）。

---

## 四、换电脑 / 新机器迁移指南

换新电脑时，只需按以下步骤操作（约 2 分钟完成）：

### 第 1 步：安装基础环境
1. 安装 **Git** 和 **Herdr App**（从 https://github.com/herdrdev/herdr-app/releases 下载），并**至少启动一次 Herdr App**（让它自动初始化 `~/.config/herdr-app/` 目录）。

### 第 2 步：拉取 `worktree-manager` 仓库并一键安装
```powershell
# 在 worktree-manager 仓库根目录执行
powershell -ExecutionPolicy Bypass -File ai-tools\herdr-multi-repo\install.ps1
```

脚本会自动完成：
1. 复制 `mods/multi-repo` 和 `mods/tabs-multirepo` 到 `%USERPROFILE%\.config\herdr-app\mods\`；
2. 复制布局文件 `workbench-multirepo.json` 到 `%USERPROFILE%\.config\herdr-app\layouts\`；
3. 调用 `herdr-app check` 校验无误并自动切换到 `workbench-multirepo` 布局、打开右侧 `Multi-Repo` 面板。

### 手动安装（macOS / Linux 或不跑脚本时）
1. 将 `mods/multi-repo` 和 `mods/tabs-multirepo` 复制到 `~/.config/herdr-app/mods/`；
2. 将 `layouts/workbench-multirepo.json` 复制到 `~/.config/herdr-app/layouts/`；
3. 在 Herdr App 中按 `Ctrl+Shift+P`（macOS 为 `Cmd+Shift+P`）搜索并切换布局为 `workbench-multirepo`。

---

## 五、回退与卸载

- **临时切回原布局**：在 Herdr App 中按 `Ctrl+Shift+P` 切回 `workbench` 或 `main`，或执行：
  ```powershell
  herdr-app do layout.switch --name workbench
  ```
- **彻底卸载**：先切回官方布局，再删除 `%USERPROFILE%\.config\herdr-app\` 下的：
  - `mods\multi-repo\`
  - `mods\tabs-multirepo\`
  - `layouts\workbench-multirepo.json`
- **紧急恢复快捷键**：Herdr App 内置 `Ctrl+Alt+Shift+Esc`，任何时候都可一键重置回官方 `main` 布局。
