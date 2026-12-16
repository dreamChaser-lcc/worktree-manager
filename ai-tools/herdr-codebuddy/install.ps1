<#
.SYNOPSIS
  一键安装（或更新 / 卸载）Herdr App 的 CodeBuddy CLI 状态识别与启动集成。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File ai-tools\herdr-codebuddy\install.ps1
  powershell -ExecutionPolicy Bypass -File ai-tools\herdr-codebuddy\install.ps1 -AddToPath
  powershell -ExecutionPolicy Bypass -File ai-tools\herdr-codebuddy\install.ps1 -Uninstall
#>
param(
  [switch]$AddToPath,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$srcRoot = $PSScriptRoot
$userHome = $env:USERPROFILE
$codebuddyHome = Join-Path $userHome ".codebuddy"
$codebuddyHooksDir = Join-Path $codebuddyHome "hooks"
$codebuddySettingsPath = Join-Path $codebuddyHome "settings.json"
$userBinDir = Join-Path $userHome "bin"
$herdrHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $userHome ".config\herdr-app" }
$herdrIconsDir = Join-Path $herdrHome "icons"
$herdrProgramsPath = Join-Path $herdrHome "programs.json"

$hookDst = Join-Path $codebuddyHooksDir "herdr-codebuddy-hook.js"
$supervisorDst = Join-Path $userBinDir "codebuddy-herdr-supervisor.js"
$cmdDst = Join-Path $userBinDir "codebuddy-herdr.cmd"
$iconDst = Join-Path $herdrIconsDir "codebuddy.png"
$hookCommand = 'node "$HOME/.codebuddy/hooks/herdr-codebuddy-hook.js"'
$configScript = Join-Path $srcRoot "scripts\configure.mjs"

$nodeBin = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeBin) {
  throw "未检测到 node，请先安装 Node.js 18+ 后重试。"
}

if ($Uninstall) {
  Write-Host "[INFO] 开始卸载 Herdr CodeBuddy 集成..." -ForegroundColor Yellow
  & $nodeBin $configScript uninstall $codebuddySettingsPath $hookCommand $herdrProgramsPath
  if ($LASTEXITCODE -ne 0) { throw "卸载配置失败" }
  foreach ($file in @($hookDst, $supervisorDst, $cmdDst, $iconDst)) {
    if (Test-Path $file) { Remove-Item -Force $file }
  }
  Write-Host "[OK] 已完成卸载并清理配置。" -ForegroundColor Green
  exit 0
}

New-Item -ItemType Directory -Force -Path $codebuddyHooksDir, $userBinDir, $herdrIconsDir | Out-Null

# 1. 复制 Hook、Supervisor、启动器与图标
Copy-Item (Join-Path $srcRoot "hook\herdr-codebuddy-hook.js") $hookDst -Force
Copy-Item (Join-Path $srcRoot "bin\codebuddy-herdr-supervisor.js") $supervisorDst -Force
Copy-Item (Join-Path $srcRoot "bin\codebuddy-herdr.cmd") $cmdDst -Force
Copy-Item (Join-Path $srcRoot "icons\codebuddy.png") $iconDst -Force
Write-Host "[OK] 已安装 Hook、Supervisor 与图标文件" -ForegroundColor Green

# 2. 幂等合并 CodeBuddy settings.json hooks 与 Herdr programs.json
$cmdPosix = $cmdDst.Replace("\", "/")
$templatePath = Join-Path $srcRoot "config\programs.codebuddy.json"
$configOut = & $nodeBin $configScript install $codebuddySettingsPath $hookCommand $herdrProgramsPath $templatePath $cmdPosix
if ($LASTEXITCODE -ne 0) { throw "合并 JSON 配置失败" }
foreach ($line in $configOut) {
  Write-Host "[OK] $line" -ForegroundColor Green
}

# 3. 检查 %USERPROFILE%\bin 是否在 PATH 中
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$pathParts = ($userPath -split ";") | Where-Object { $_.Trim() -ne "" }
$inPath = $pathParts | Where-Object { $_.TrimEnd("\") -ieq $userBinDir.TrimEnd("\") }
if (-not $inPath) {
  if ($AddToPath) {
    $newPath = if ($userPath) { "$userPath;$userBinDir" } else { $userBinDir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Write-Host "[OK] 已将 $userBinDir 加入用户 PATH（重开终端后生效）" -ForegroundColor Green
  } else {
    Write-Host "[TIP] 如需在命令行直接输入 codebuddy-herdr，可加 -AddToPath 将 $userBinDir 加入 PATH。" -ForegroundColor Cyan
  }
}

Write-Host "[DONE] Herdr CodeBuddy CLI 识别与状态上报套件安装完成！" -ForegroundColor Green
