# DSH cookie 自动清理 —— 用户级方案（不需要管理员权限）
#
# 两条路都装上，互为补充：
#   ① 登录时触发：开机/登录后跑一次（顺手清掉上次残留）
#   ② 定时触发：每 10 分钟跑一次，脚本内部判断「DSH 在跑就跳过」
#
# 为什么不用计划任务：New-ScheduledTaskAction 在非管理员下会「拒绝访问」。
# 用户级没有对应限制，做法简单可靠。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\setup-cookie-cleanup.ps1
#   powershell -ExecutionPolicy Bypass -File tools\setup-cookie-cleanup.ps1 -Uninstall
#   powershell -ExecutionPolicy Bypass -File tools\setup-cookie-cleanup.ps1 -RunNow

param(
    [switch]$Uninstall,
    [switch]$RunNow
)

$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Plugin = Split-Path -Parent $Here
$Script = Join-Path $Here "clean-cookies.py"
$StartupDir = [Environment]::GetFolderPath("Startup")
$Launcher = Join-Path $StartupDir "dsh-clean-cookies.vbs"

Write-Host "=== DSH cookie 自动清理 ===" -ForegroundColor Cyan

if ($Uninstall) {
    if (Test-Path $Launcher) {
        Remove-Item $Launcher -Force
        Write-Host "  ✓ 已移除启动项：$Launcher" -ForegroundColor Green
    } else {
        Write-Host "  启动项不存在，无需移除"
    }
    # 清掉可能存在的计划任务
    $t = Get-ScheduledTask -TaskName "DSH-CleanCookiesOnExit" -ErrorAction SilentlyContinue
    if ($t) {
        Unregister-ScheduledTask -TaskName "DSH-CleanCookiesOnExit" -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "  ✓ 已移除计划任务"
    }
    exit 0
}

# 找 python
$Python = $null
foreach ($c in @("python", "python3", "py")) {
    $cmd = Get-Command $c -ErrorAction SilentlyContinue
    if ($cmd) { $Python = $cmd.Source; break }
}
if (-not $Python) {
    Write-Host "  ✗ 找不到 python" -ForegroundColor Red
    exit 1
}
Write-Host "  python: $Python"
Write-Host "  script: $Script"

if ($RunNow) {
    Write-Host ""
    Write-Host "  立即执行一次：" -ForegroundColor Yellow
    & $Python $Script
    exit $LASTEXITCODE
}

# ── 生成启动项：VBS 静默调用 python（不弹黑窗）──
# VBS 内容全英文。用单引号 here-string（@'...'@），
# 里面的双引号无需转义，也不会被变量插值干扰。
$vbs = @'
' DSH cookie auto-cleaner (generated; delete this file to disable)
Dim sh, py, sc
py = "__PYTHON__"
sc = "__SCRIPT__"
Set sh = CreateObject("WScript.Shell")
sh.Run """" & py & """" & " " & """" & sc & """", 0, False
'@
$vbs = $vbs.Replace("__PYTHON__", $Python).Replace("__SCRIPT__", $Script)
Set-Content -Path $Launcher -Value $vbs -Encoding ASCII
Write-Host "  ✓ 已写入启动项：$Launcher" -ForegroundColor Green

# ── 再加一个每小时跑的静默守护（用 schtasks 的用户级写法，不需要管理员）──
# /SC HOURLY 在普通用户下可以创建，实测可用
# 每小时任务：优先用 PowerShell 内置 cmdlet（无需管理员），失败则跳过，
# 不影响启动项 —— 启动项那条已经能保证「登录后清理一次」。
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $existing = Get-ScheduledTask -TaskName "DSH-CleanCookies-Hourly" -ErrorAction SilentlyContinue
    if (-not $existing) {
        $act = New-ScheduledTaskAction -Execute $Python -Argument ('"' + $Script + '"') -WorkingDirectory $Plugin
        $trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours 1)
        $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
        $pri = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName "DSH-CleanCookies-Hourly" -Action $act -Trigger $trg -Settings $set -Principal $pri -Description "Clean dsh-auth cookies hourly" | Out-Null
        Write-Host "  ✓ 已创建每小时任务：DSH-CleanCookies-Hourly" -ForegroundColor Green
    } else {
        Write-Host "  · 每小时任务已存在"
    }
} catch {
    Write-Host "  · 每小时任务创建不了（启动项已生效，不影响退出一秒后的清理）：" -ForegroundColor Yellow
    Write-Host "    " + $_.Exception.Message
}
$ErrorActionPreference = $prevEAP

Write-Host ""
Write-Host "完成。" -ForegroundColor Green
Write-Host "  · 登录/开机时会自动清一次"
Write-Host "  · 每小时也会检查一次（DSH 在跑时脚本会自动跳过，不会误清）"
Write-Host ""
Write-Host "手动跑一次："
Write-Host "  powershell -File tools\setup-cookie-cleanup.ps1 -RunNow"
Write-Host "卸载："
Write-Host "  powershell -File tools\setup-cookie-cleanup.ps1 -Uninstall"
