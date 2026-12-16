﻿# 115 hub watchdog: keep node server.js alive on port 7788
# ASCII only on purpose (Windows PowerShell 5.1 reads non-BOM files as ANSI)

$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root 'data\logs'
$wlog = Join-Path $logs 'watchdog.log'
$node = Join-Path $PSScriptRoot 'node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = 'node' }
$notifier = Join-Path $root 'tools\notify-mail.js'
$pauseFile = Join-Path $root 'data\watchdog.paused'
$hb = Join-Path $root 'data\watchdog.heartbeat'

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\Hub115Watchdog', [ref]$createdNew)
if (-not $createdNew) {
  # Another watchdog exists. If its heartbeat is older than 2 minutes it is stuck: kill it and take over.
  $stale = $true
  try {
    if (Test-Path -LiteralPath $hb) {
      $age = ((Get-Date) - (Get-Item -LiteralPath $hb).LastWriteTime).TotalSeconds
      if ($age -lt 120) { $stale = $false }
    }
  } catch {}
  if (-not $stale) { exit }
  try {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction Stop |
      Where-Object { $_.CommandLine -match 'watchdog\.ps1' -and $_.ProcessId -ne $PID } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  } catch {}
  Start-Sleep -Seconds 2
  $createdNew = $false
  $mutex = New-Object System.Threading.Mutex($true, 'Global\Hub115Watchdog', [ref]$createdNew)
  if (-not $createdNew) { exit }
}

function WriteLog($msg) {
  $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $msg
  try { Add-Content -LiteralPath $wlog -Value $line -Encoding utf8 } catch {}
}

function SendMail($mode) {
  if (-not (Test-Path -LiteralPath $notifier)) { return }
  try {
    Start-Process -FilePath $node -ArgumentList @($notifier, $mode) -WorkingDirectory $root -WindowStyle Hidden | Out-Null
    WriteLog ('mail notify issued: ' + $mode)
  } catch {
    WriteLog ('mail notify failed: ' + $mode)
  }
}

function TestHub {
  try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:7788/api/status' -TimeoutSec 6 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function GetServerProcs {
  try {
    return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop |
      Where-Object { $_.CommandLine -match 'server\.js' })
  } catch {
    return @()
  }
}

function StartHub {
  $script:launched = $false
  $procs = @(GetServerProcs)
  if ($procs.Count -gt 0) {
    $now = Get-Date
    $oldest = ($procs | ForEach-Object { $_.CreationDate } | Sort-Object | Select-Object -First 1)
    $ageSec = 0
    try { $ageSec = ($now - [datetime]$oldest).TotalSeconds } catch {}
    if ($ageSec -lt 90) {
      WriteLog ('probe failed, server still starting pid=' + $procs[0].ProcessId)
      return
    }
    foreach ($p in $procs) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    WriteLog ('removed stale server process count=' + $procs.Count)
    Start-Sleep -Seconds 2
  }
  $env:NO_OPEN = '1'
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $out = Join-Path $logs ('server-' + $stamp + '.log')
  $err = Join-Path $logs ('server-' + $stamp + '.err.log')
  $p = Start-Process -FilePath $node -ArgumentList @('server.js') -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
  if ($p) {
    $script:launched = $true
    WriteLog ('service down, relaunch issued pid=' + $p.Id)
  } else {
    WriteLog 'service down, relaunch failed'
  }
}

function MarkRecovered {
  WriteLog 'service recovered'
  $script:fail = 0
  $script:mailDownSent = $false
  $script:restartFails = 0
}

WriteLog 'watchdog started'
$fail = 0
$mailDownSent = $false
$lastDownMailAt = [datetime]::MinValue
$restartFails = 0

while ($true) {
  try { Set-Content -LiteralPath $hb -Value (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') -Encoding ascii } catch {}
  if (Test-Path -LiteralPath $pauseFile) { $fail = 0; Start-Sleep -Seconds 5; continue }
  if (-not (TestHub)) {
    $fail++
    WriteLog ('probe failed, count=' + $fail)
    if ($fail -ge 2) {
      StartHub
      if ($script:launched) { $restartFails++ }
      # 只在连续三次失败、确认不是几十秒的抖动时发一封；
      # 恢复不再发信，30 分钟内反复掉线也只保留一封。
      if ($fail -ge 3 -and -not $mailDownSent -and ((Get-Date) - $lastDownMailAt).TotalMinutes -ge 30) {
        SendMail 'down'
        $mailDownSent = $true
        $script:lastDownMailAt = Get-Date
      } elseif ($restartFails -ge 3) {
        WriteLog 'restart loop, mail suppressed'
      }
      Start-Sleep -Seconds 10
      if (TestHub) {
        MarkRecovered
      }
    } else {
      Start-Sleep -Seconds 5
    }
  } elseif ($fail -gt 0) {
    MarkRecovered
  }
  if ($fail -eq 0) { Start-Sleep -Seconds 20 }
}
