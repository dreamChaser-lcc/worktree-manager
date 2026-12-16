<#
.SYNOPSIS
  一键安装 Herdr App 的 Multi-Repo Mod 与布局到当前电脑的 ~/.config/herdr-app/。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File ai-tools/herdr-multi-repo/install.ps1
#>
param(
  [switch]$NoSwitch
)

$ErrorActionPreference = "Stop"

$srcRoot = $PSScriptRoot
$herdrHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE ".config\herdr-app" }

if (-not (Test-Path $herdrHome)) {
  Write-Warning "未检测到 $herdrHome，请确认已安装并至少启动过一次 Herdr App。仍将创建目录并复制文件。"
  New-Item -ItemType Directory -Path $herdrHome -Force | Out-Null
}

$modsDst = Join-Path $herdrHome "mods"
$layoutsDst = Join-Path $herdrHome "layouts"
New-Item -ItemType Directory -Path (Join-Path $modsDst "multi-repo"), (Join-Path $modsDst "tabs-multirepo"), (Join-Path $modsDst "agent-trace"), $layoutsDst -Force | Out-Null

# 0. 若仓库中存在后端共用解析引擎，先同步最新份到 agent-trace Mod（保持单一事实来源）
$sharedParserSrc = Join-Path $srcRoot "..\..\server\src\core\session-trace-parser.js"
if (Test-Path $sharedParserSrc) {
  Copy-Item $sharedParserSrc (Join-Path $srcRoot "mods\agent-trace\session-trace-parser.mjs") -Force
}

# 1. 复制 Mods
Copy-Item (Join-Path $srcRoot "mods\multi-repo\*") (Join-Path $modsDst "multi-repo\") -Force
Copy-Item (Join-Path $srcRoot "mods\tabs-multirepo\*") (Join-Path $modsDst "tabs-multirepo\") -Force
Copy-Item (Join-Path $srcRoot "mods\agent-trace\*") (Join-Path $modsDst "agent-trace\") -Force

# 2. 复制 Layout（零第三方 Mod 依赖：Files/Changes 直接使用 Herdr App 官方内置面板）
Copy-Item (Join-Path $srcRoot "layouts\workbench-multirepo.json") $layoutsDst -Force

Write-Host "[OK] 已复制到 $herdrHome" -ForegroundColor Green

# 3. 查找 herdr-app 可执行文件并做校验 + 切换布局
$herdrBin = (Get-Command herdr-app -ErrorAction SilentlyContinue).Source
if (-not $herdrBin) {
  $candidates = @(
    "D:\softwares\herdr-app\herdr-app.exe",
    "$env:LOCALAPPDATA\Programs\herdr-app\herdr-app.exe"
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { $herdrBin = $c; break }
  }
}

if ($herdrBin) {
  Write-Host "[INFO] 使用 $herdrBin 校验 Mod..."
  & $herdrBin check (Join-Path $modsDst "multi-repo")
  & $herdrBin check (Join-Path $modsDst "tabs-multirepo")
  & $herdrBin check (Join-Path $modsDst "agent-trace")

  if (-not $NoSwitch) {
    try {
      & $herdrBin do layout.switch --name workbench-multirepo | Out-Null
      & $herdrBin do layout.select --stack panel-body --child multi-repo | Out-Null
      & $herdrBin do layout.show --id panel | Out-Null
      Write-Host "[OK] 已自动切换并打开 Multi-Repo 面板 (workbench-multirepo)" -ForegroundColor Green
    } catch {
      Write-Warning "Herdr App 当前可能未启动，未能自动切换布局。启动后按 Ctrl+Shift+P 选择布局 'workbench-multirepo' 即可。"
    }
  }
} else {
  Write-Warning "未在 PATH 中找到 herdr-app.exe，跳过自动校验和切换。请启动 Herdr App 后按 Ctrl+Shift+P 切换到布局 'workbench-multirepo'。"
}
