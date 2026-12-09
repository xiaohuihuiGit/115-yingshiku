# 项目源码备份：把代码和文档打包到项目外的 backups/，不含 data/ 下的隐私数据。
# 用法：双击根目录「备份项目.bat」，或 powershell -ExecutionPolicy Bypass -File tools\backup-project.ps1
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$dest = Join-Path (Split-Path -Parent $root) 'backups'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tmp = Join-Path $env:TEMP ('115-yingshiku-backup-' + $stamp)

New-Item -ItemType Directory -Path $dest -Force | Out-Null
if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

# 只备代码和文档；data/ 里有 115 Cookie、资源站登录态、账号和播放记录，不能进备份包
robocopy $root $tmp /E /XD .git data node_modules backups /XF *.zip *.7z *.rar | Out-Null
if ($LASTEXITCODE -ge 8) { throw ('robocopy 失败，退出码 ' + $LASTEXITCODE) }

$zip = Join-Path $dest ('115-yingshiku_' + $stamp + '.zip')
Compress-Archive -Path (Join-Path $tmp '*') -DestinationPath $zip -Force
Remove-Item -LiteralPath $tmp -Recurse -Force

# Git 历史单独存一份 bundle；没有 .git 就跳过
$bundle = $null
if (Test-Path -LiteralPath (Join-Path $root '.git')) {
  $bundle = Join-Path $dest ('115-yingshiku_' + $stamp + '.bundle')
  & git -C $root bundle create $bundle --all | Out-Null
}

# 只留最近 14 份，避免备份盘被旧包塞满
foreach ($pattern in @('115-yingshiku_*.zip', '115-yingshiku_*.bundle')) {
  $files = @(Get-ChildItem -LiteralPath $dest -Filter $pattern -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime)
  if ($files.Count -gt 14) {
    $files | Select-Object -First ($files.Count - 14) | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
  }
}

Write-Output ('备份完成：' + $zip)
if ($bundle) { Write-Output ('Git 历史：' + $bundle) }
Write-Output ('备份目录：' + $dest)
