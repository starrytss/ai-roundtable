# 依問題內容自動回答安裝程式，並記錄每一題；登入視窗只確認有出現登入指示，不真的登入
param([string]$Script, [string]$Yes = 'NOTHING')
$ErrorActionPreference = 'Continue'
$global:YesPattern = @{ muse = 'Muse|下載並執行|Download and run'; delete = '刪除|Delete' }[$Yes]; if (-not $global:YesPattern) { $global:YesPattern = 'NOTHING' }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function global:Read-Host($p) {
  $a = if ("$p" -match '1/2') { '2' } elseif ("$p" -match 'Y/N') { if ("$p" -match $global:YesPattern) { 'Y' } else { 'N' } } else { '' }
  Write-Host "  [Q] $p => $a"; $a
}
function global:Clear-Host {}
function global:Start-Process {
  $all = ($args | ForEach-Object { $_ }) -join ' '
  if ($all -match 'muse login') {
    $o = Join-Path $env:RUNNER_TEMP 'login.txt'
    $p = Microsoft.PowerShell.Management\Start-Process powershell -ArgumentList '-NoProfile', '-Command', 'muse login' -PassThru -RedirectStandardOutput $o -RedirectStandardError "$o.err"
    Start-Sleep 25; taskkill /T /F /PID $p.Id 2>&1 | Out-Null; Start-Sleep 1
    $t = (Get-Content $o, "$o.err" -ErrorAction SilentlyContinue) -join "`n"
    Write-Host "  [login] chars=$($t.Length) url=$($t -match 'https://') code=$($t -match '(?i)code')"
    if ($t -notmatch 'https://') { Write-Host ($t.Substring(0, [Math]::Min(600, $t.Length))) }
  } else { Write-Host "  [Start-Process skipped] $all" }
}
. $Script
