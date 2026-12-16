# Herdr App CodeBuddy CLI 集成套件

让 [Herdr App](https://github.com/herdrdev/herdr-app) 原生识别 **CodeBuddy CLI**，支持应用图标展示、新建菜单直达启动，以及实时状态灯上报（`working` / `blocked` / `done` / `idle`）。

---

## 一、实现原理

Herdr App 只解析**终端 PTY 输出流中的 `OSC 7501` 控制序列**，而 CodeBuddy Hook 子进程的 `stdout` 是管道，直接写无法到达 PTY。因此本套件通过两段轻量桥接解决：

```text
CodeBuddy CLI 生命周期事件 (SessionStart / PreToolUse / Stop / Notification ...)
        │
        ▼ (stdin JSON)
~/.codebuddy/hooks/herdr-codebuddy-hook.js
        │  写入状态文件：%TEMP%/herdr-codebuddy-status/<HC_TERMINAL_ID>.state
        ▼
~/bin/codebuddy-herdr-supervisor.js  (由 ~/bin/codebuddy-herdr.cmd 拉起，stdout 即 PTY)
        │  每 200ms 轮询状态变化 → 往 PTY 补写 \x1b]7501;state=<state>:app=codebuddy\x1b\
        ▼
Herdr App 实时更新 Tab / 侧边栏状态灯与 CodeBuddy 图标
```

- 在非 Herdr 环境下（无 `HC_TERMINAL_ID`）自动静默，零副作用；
- `codebuddy` 本体使用 `stdio: 'inherit'` 直接接管 PTY，不改变任何交互快捷键（含 `Ctrl+C`、`Ctrl+O`）。

---

## 二、目录结构

```text
ai-tools/herdr-codebuddy/
├── README.md                          本说明文档
├── install.ps1                        Windows 一键幂等安装 / 卸载脚本
├── hook/
│   └── herdr-codebuddy-hook.js        CodeBuddy Hook 事件 → 状态文件落盘脚本
├── bin/
│   ├── codebuddy-herdr-supervisor.js  PTY Supervisor（轮询状态文件上报 OSC 7501）
│   └── codebuddy-herdr.cmd            Windows 启动入口
├── icons/
│   └── codebuddy.png                  Herdr App 内 CodeBuddy 程序图标
└── config/
    └── programs.codebuddy.json        Herdr programs.json 的 codebuddy 声明模板
```

---

## 三、一键安装与新机器迁移

在 `worktree-manager` 仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File ai-tools\herdr-codebuddy\install.ps1
```

可选参数：
- `-AddToPath`：顺手把 `%USERPROFILE%\bin` 加入当前用户的 `PATH`，之后也可在任意终端或平台设置里直接调用 `codebuddy-herdr`；
- `-Uninstall`：干净卸载已安装的脚本与配置项（保留你的其他 Hook 与其他程序配置）。

脚本会自动完成（全部幂等，修改 `settings.json` 前自动备份 `.bak`）：
1. 复制 Hook 脚本到 `~/.codebuddy/hooks/herdr-codebuddy-hook.js`；
2. 合并 10 个生命周期事件到 `~/.codebuddy/settings.json`（保留已有的其他 Hook）；
3. 复制 Supervisor 与启动器到 `~/bin/`；
4. 复制图标到 `~/.config/herdr-app/icons/codebuddy.png`；
5. 自动按当前用户路径合并 `programs.codebuddy` 到 `~/.config/herdr-app/programs.json`。

---

## 四、进阶提示（与 Worktree Manager 联动）

在 Worktree Manager 的「设置 → Agent CLI 配置」中，如果把 CodeBuddy CLI 的命令从 `codebuddy` 改为 `codebuddy-herdr`（需先加 `-AddToPath` 或填绝对路径 `%USERPROFILE%\bin\codebuddy-herdr.cmd`），从平台一键派发出来的 Herdr 终端也会自动点亮 Herdr 的运行/等待/完成状态灯。
